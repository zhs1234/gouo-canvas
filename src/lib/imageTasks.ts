import type { TaskParams, TaskRecord } from '../types'
import { DEFAULT_PARAMS } from '../types'
import { useStore, ensureImageCached, cacheImage, executeTask } from '../store'
import { putTask, storeImage } from './db'
import { orderInputImagesForMask } from './mask'
import { validateMaskMatchesImage } from './canvasImage'
import { getCurrentUser, getImageModelQuote, getImagePrice, getMaxTaskImages } from './gouoBackend'
import { getChangedParams, normalizeTaskParams } from './paramCompatibility'
import { getTransparentTaskFields } from './transparentImage'
import { getActionableErrorMessage, requestUserCenter } from './userGuidance'
import { isStorageScopeCurrent } from './storageScope'
import { formatPoints } from './accountUsage'
import { MAX_PROMPT_LENGTH, promptCodePointLength } from './inputValidation'
import { assertImageInputPayloadSize } from './imageApiShared'

interface ImageTaskInput {
  prompt: string
  model?: string
  params?: Partial<TaskParams>
  inputImageIds?: string[]
  maskImageId?: string
  maskTargetImageId?: string
  allowFullMask?: boolean
  source: NonNullable<TaskRecord['source']>
  requestId?: string
  // model 与全局模型不同时，调用方展示给用户的价格版本（如画布节点单独选择的模型）
  priceVersion?: string
  // 调用方已取消（如 Agent 点了停止）时，在任务落库并派发前放弃
  signal?: AbortSignal
}

type SubmitOptions = { allowFullMask?: boolean }
const pendingRequests = new Map<string, Promise<string>>()

export function submitImageTask(input: ImageTaskInput): Promise<string> {
  if (!input.prompt.trim()) return Promise.reject(new Error('请输入提示词'))
  if (promptCodePointLength(input.prompt) > MAX_PROMPT_LENGTH) return Promise.reject(new Error(`提示词不能超过 ${MAX_PROMPT_LENGTH} 字，请精简后再生成`))
  if (input.inputImageIds && (input.inputImageIds.length > 16 || input.inputImageIds.some((id) => typeof id !== 'string' || !id))) return Promise.reject(new Error('参考图片无效'))
  if (input.params?.n !== undefined && (!Number.isInteger(input.params.n) || input.params.n < 1 || input.params.n > getMaxTaskImages())) return Promise.reject(new Error(`图片数量必须为 1 到 ${getMaxTaskImages()}`))
  if (input.requestId && !/^[a-zA-Z0-9_:-]{1,512}$/.test(input.requestId)) return Promise.reject(new Error('任务请求标识无效，请重新发起任务'))
  if (input.requestId && pendingRequests.has(input.requestId)) return pendingRequests.get(input.requestId)!
  const request = submitFromInput({}, input).then((id) => {
    if (!id) throw new Error('任务未能提交')
    return id
  })
  if (input.requestId) {
    pendingRequests.set(input.requestId, request)
    void request.finally(() => pendingRequests.delete(input.requestId!)).catch(() => {})
  }
  return request
}

export function submitTask(options: SubmitOptions = {}) {
  return submitFromInput(options)
}

async function submitFromInput(options: SubmitOptions = {}, input?: ImageTaskInput): Promise<string | undefined> {
  if (!input && useStore.getState().isSubmitting) return
  if (!input) useStore.setState({ isSubmitting: true })
  try {
    const state = useStore.getState()
    const { settings, showToast, setConfirmDialog } = state
    const prompt = input?.prompt ?? state.prompt
    const params = input ? { ...DEFAULT_PARAMS, ...input.params } : state.params
    const inputImages = input ? await Promise.all((input.inputImageIds ?? []).map(async (id) => {
      const dataUrl = await ensureImageCached(id)
      if (!dataUrl) throw new Error(`参考图片不存在：${id}`)
      return { id, dataUrl }
    })) : state.inputImages
    const maskDataUrl = input?.maskImageId ? await ensureImageCached(input.maskImageId) : undefined
    if (input?.maskImageId && !maskDataUrl) throw new Error('遮罩图片不存在，请重新绘制遮罩')
    const maskDraft = input ? (maskDataUrl ? {
      targetImageId: input.maskTargetImageId ?? input.inputImageIds?.[0] ?? '',
      maskDataUrl,
    } : null) : state.maskDraft
    if (input?.requestId) {
      const existing = useStore.getState().tasks.find((task) => task.requestId === input.requestId)
      if (existing) return existing.id
    }

    const model = input?.model || settings.model

    if (!prompt.trim()) {
      if (input) throw new Error('请输入提示词')
      showToast('请输入提示词', 'error')
      return
    }
    // 与服务端图片接口的上限一致，超出时不建任务；画布和 Agent 的入口在 submitImageTask 里同样拦截
    if (promptCodePointLength(prompt) > MAX_PROMPT_LENGTH) {
      showToast(`提示词不能超过 ${MAX_PROMPT_LENGTH} 字，请精简后再生成`, 'error')
      return
    }

    // 落库前按 Base64 长度检查，避免同时解码多张大图。转为 PNG 后发送前再核验实际字节数。
    if (inputImages.length) {
      const urls = inputImages.map((image) => image.dataUrl)
      if (maskDraft) urls.push(maskDraft.maskDataUrl)
      assertImageInputPayloadSize(urls.map((url) => {
        const start = url.indexOf(';base64,')
        if (start < 0) return 0
        const padding = url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0
        return Math.floor((url.length - start - 8) * 3 / 4) - padding
      }))
    }

    let quote: Awaited<ReturnType<typeof getImageModelQuote>>
    try {
      quote = await getImageModelQuote(model, inputImages.length, Boolean(maskDraft), params.n, input?.model && input.model !== settings.model ? input.priceVersion : settings.gouoPriceVersion, params)
    } catch (err) {
      if (input) throw err
      showToast(err instanceof Error ? err.message : String(err), 'error')
      return
    }
    // 余额明显不够时不建任务，免得先提示"已提交"再失败；读不到余额就交给服务端判断
    const user = await getCurrentUser().catch(() => null)
    const cost = getImagePrice(quote, params)
    if (typeof user?.balance_cny === 'number' && user.balance_cny + 1e-9 < cost) {
      const message = `余额不足：本次预计 ${formatPoints(cost)}，当前余额 ${formatPoints(user.balance_cny)}`
      requestUserCenter('topup')
      if (input) throw new Error(message)
      showToast(`${message}，请先充值`, 'error')
      return
    }

    let orderedInputImages = inputImages
    let maskImageId: string | null = null
    let maskTargetImageId: string | null = null

    if (maskDraft) {
      try {
        orderedInputImages = orderInputImagesForMask(inputImages, maskDraft.targetImageId)
        const coverage = await validateMaskMatchesImage(maskDraft.maskDataUrl, orderedInputImages[0].dataUrl)
        if (coverage === 'full' && !(input?.allowFullMask ?? options.allowFullMask)) {
          if (input) throw new Error('遮罩覆盖整张图片，请确认全图重绘后再次提交')
          setConfirmDialog({
            title: '确认编辑整张图片？',
            message: '当前遮罩覆盖了整张图片，提交后可能会重绘全部内容。是否继续？',
            confirmText: '继续提交',
            tone: 'warning',
            action: () => {
              void submitTask({ allowFullMask: true })
            },
          })
          return
        }
        maskImageId = await storeImage(maskDraft.maskDataUrl, 'mask')
        cacheImage(maskImageId, maskDraft.maskDataUrl)
        maskTargetImageId = maskDraft.targetImageId
      } catch (err) {
        if (input) throw err
        if (!inputImages.some((img) => img.id === maskDraft.targetImageId)) {
          useStore.getState().clearMaskDraft()
        }
        showToast(getActionableErrorMessage(err instanceof Error ? err.message : String(err)), 'error')
        return
      }
    }

    // 持久化输入图片到 IndexedDB（此前只在内存缓存中）
    for (const img of orderedInputImages) {
      await storeImage(img.dataUrl)
    }

    const transparent = getTransparentTaskFields(normalizeTaskParams(params), prompt.trim(), Boolean(quote.transparent))
    const taskParams = transparent.params
    const normalizedParamPatch = getChangedParams(params, taskParams)
    if (!input && useStore.getState().params === params && Object.keys(normalizedParamPatch).length) {
      useStore.getState().setParams(normalizedParamPatch)
    }

    const taskId = crypto.randomUUID()
    const task: TaskRecord = {
      id: taskId,
      source: input?.source ?? { kind: 'generate' },
      requestId: input?.requestId ?? taskId,
      prompt: prompt.trim(),
      params: taskParams,
      apiModel: model,
      gouoPriceVersion: quote.price_version,
      gouoPriceCNY: getImagePrice(quote, { ...taskParams, n: 1 }),
      inputImageIds: orderedInputImages.map((i) => i.id),
      maskTargetImageId,
      maskImageId,
      transparentOutput: transparent.transparentOutput,
      transparentPrompt: transparent.transparentPrompt,
      nativeTransparent: transparent.nativeTransparent,
      outputImages: [],
      status: 'running',
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
      elapsed: null,
    }

    if (!isStorageScopeCurrent()) throw new Error('账号已切换，请刷新页面')
    // 等待报价、读取和保存图片期间可能已被取消；落库后任务会派发并计费，不能再中断
    input?.signal?.throwIfAborted()
    await putTask(task)
    useStore.getState().setTasks([task, ...useStore.getState().tasks])
    useStore.getState().showToast(input ? '任务已提交，可在「我的作品」查看进度' : '任务已提交，生成结果会显示在输入框下方', 'success')

    const latest = useStore.getState()
    // 提交成功后清空输入框；等待报价或保存期间编辑的新草稿不能随旧任务一起清空。
    if (!input && latest.prompt === prompt && latest.inputImages === inputImages && latest.maskDraft === maskDraft) {
      latest.setPrompt('')
      latest.clearInputImages()
    }

    // 异步调用 API
    void executeTask(taskId)
    return taskId
  } catch (err) {
    console.warn('提交任务失败', err)
    if (input) throw err
    useStore.getState().showToast(`提交失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  } finally {
    if (!input) useStore.setState({ isSubmitting: false })
  }
}

