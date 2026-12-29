import type { TaskRecord } from '../types'
import { deleteUnreferencedImageIds, executeTask, storeTaskOutputImages, useStore } from '../store'
import { formatPoints } from './accountUsage'
import { readBatchOutput, type CallApiResult } from './api'
import { putTask } from './db'
import { getImageModelQuote, getImagePrice, GouoPriceChangedError } from './gouoBackend'
import { normalizeTaskParams } from './paramCompatibility'
import { isStorageScopeCurrent } from './storageScope'
import { getTransparentTaskFields } from './transparentImage'

const pending = new Set<string>()

function checkSource(task: TaskRecord) {
  if (!isStorageScopeCurrent()) throw new Error('账号已切换，请刷新页面')
  const { tasks } = useStore.getState()
  const current = tasks.find((item) => item.id === task.id)
  if (!current || current.cloudHiddenAt || current.status !== 'done' || current.requestId !== task.requestId ||
    current.outputErrors !== task.outputErrors || current.outputImages !== task.outputImages) {
    throw new Error('作品已变化，请重新打开后再试')
  }
  if (tasks.some((item) => item.supplementFor === task.id)) {
    throw new Error('已创建补图任务，请到我的作品查看或重试该任务')
  }
  return current
}

// 取回的图片按原序号插回，仍缺失的序号不占用 outputImages 的位置。
async function restoreOutputs(task: TaskRecord, found: Map<number, CallApiResult>) {
  const slots = [...found.keys()].sort((a, b) => a - b)
  const stored = await storeTaskOutputImages(task, slots.map((index) => found.get(index)!.images[0]))
  let saved = false
  try {
    const current = checkSource(task)
    const remaining = task.outputErrors!.filter((item) => !found.has(item.requestIndex))
    const outputs = [...current.outputImages]
    const originals = current.transparentOutput ? [...(current.transparentOriginalImages ?? outputs)] : undefined
    const actual = { ...current.actualParamsByImage }
    const prompts = { ...current.revisedPromptByImage }
    slots.forEach((slot, i) => {
      const position = slot - remaining.filter((item) => item.requestIndex < slot).length
      const id = stored.outputIds[i]
      const result = found.get(slot)!
      outputs.splice(position, 0, id)
      originals?.splice(position, 0, stored.transparentOriginalImageIds?.[i] || id)
      const params = result.actualParamsList?.[0] ?? result.actualParams
      if (params) actual[id] = params
      const prompt = result.revisedPrompts?.[0]
      if (prompt) prompts[id] = prompt
    })
    const patch: Partial<TaskRecord> = {
      outputImages: outputs, transparentOriginalImages: originals,
      outputErrors: remaining.length ? remaining : undefined,
      actualParams: { ...current.actualParams, n: outputs.length },
      actualParamsByImage: actual, revisedPromptByImage: prompts,
    }
    await putTask({ ...current, ...patch })
    saved = true
    const latest = checkSource(task)
    const merged = { ...latest, ...patch }
    const state = useStore.getState()
    state.setTasks(state.tasks.map((item) => item === latest ? merged : item))
    void import('./serverLibrary').then((module) => module.recordServerTask(merged.id))
    return merged
  } catch (error) {
    if (!saved) await deleteUnreferencedImageIds([...stored.outputIds, ...(stored.transparentOriginalImageIds ?? [])])
    throw error
  }
}

export function retryFailedImages(task: TaskRecord) {
  return prepareRetry(task, true)
}

export function retryTask(task: TaskRecord) {
  return prepareRetry(task, false)
}

async function prepareRetry(original: TaskRecord, partial: boolean, confirmedVersion?: string) {
  if (pending.has(original.id)) return
  pending.add(original.id)
  const { settings, showToast, setConfirmDialog } = useStore.getState()
  try {
    if (!isStorageScopeCurrent()) throw new Error('账号已切换，请刷新页面')
    let task = original
    if (partial) {
      task = checkSource(task)
      if (!confirmedVersion && task.cloudId && task.outputImages.length + (task.outputErrors?.length ?? 0) > task.params.n) {
        const { refreshBatchOutputs } = await import('./serverLibrary')
        task = checkSource(await refreshBatchOutputs(task))
        if (!task.outputErrors?.length) {
          showToast('云端已补齐原图，未新增扣费', 'success')
          return
        }
      }
      const failed = task.outputErrors ?? []
      const slots = new Set(failed.map((item) => item.requestIndex))
      const n = task.params.n
      if (!task.outputImages.length || !failed.length || !Number.isInteger(n) || n > 10 ||
        slots.size !== failed.length || task.outputImages.length + slots.size !== n ||
        failed.some(({ requestIndex }) => !Number.isInteger(requestIndex) || requestIndex < 0 || requestIndex >= n)) {
        throw new Error('缺少可靠的失败序号，未提交补图')
      }
      // 退款是终态。确认时再次核对原作品和报价，不重复读取大图。
      if (!confirmedVersion) {
        showToast('正在核对原请求，取回已有图片不扣费', 'success')
        const indices = [...slots].sort((a, b) => a - b)
        const results = await Promise.allSettled(indices.map((index) =>
          readBatchOutput(`${task.requestId ?? task.id}:${index}`, task.params.output_format),
        ))
        const found = new Map<number, CallApiResult>()
        const unknown: number[] = []
        results.forEach((result, i) => {
          if (result.status === 'rejected') unknown.push(indices[i] + 1)
          else if (result.value) found.set(indices[i], result.value)
        })
        checkSource(task)
        if (found.size) {
          task = await restoreOutputs(task, found)
          showToast(`已取回 ${found.size} 张原图，未新增扣费`, 'success')
        }
        if (unknown.length) throw new Error(`第 ${unknown.join('、')} 张尚未确认退款，请稍后核对使用记录。未提交补图`)
        if (!task.outputErrors?.length) return
      }
    }
    const model = task.apiModel || settings.model
    const params = partial ? { ...task.params, n: task.outputErrors!.length } : task.params
    let quote: Awaited<ReturnType<typeof getImageModelQuote>>
    let changed = false
    try {
      quote = await getImageModelQuote(model, task.inputImageIds.length, Boolean(task.maskImageId), params.n, confirmedVersion ?? task.gouoPriceVersion, params)
    } catch (error) {
      if (!(error instanceof GouoPriceChangedError)) throw error
      quote = error.quote
      changed = true
    }
    if (!isStorageScopeCurrent()) throw new Error('账号已切换，请刷新页面')
    if (partial) checkSource(task)
    if (!confirmedVersion || changed) {
      const price = changed ? `模型「${quote.id}」按原参数当前价格为 ${formatPoints(getImagePrice(quote, { ...params, n: 1 }))}/张。重试会` : '将'
      const cost = `${price}新建 ${params.n} 次单图请求，全部成功预计扣费 ${formatPoints(getImagePrice(quote, params))}。`
      const scope = partial
        ? `仅补第 ${task.outputErrors!.map((item) => item.requestIndex + 1).join('、')} 张，原请求已退款。补图另存为新作品，保留原图。`
        : (task.outputImages.length && task.outputErrors?.length ? '本次会重新生成整组图片，包含已经成功的图片。' : '') + '原任务可能已扣费，请先在用户中心的使用记录核对。'
      let used = false
      setConfirmDialog({
        title: changed ? '确认重试价格' : partial ? '确认付费补图' : '确认付费重试',
        message: cost + scope,
        confirmText: partial ? `确认补 ${params.n} 张` : changed ? '按当前价格重试' : '新建付费请求',
        action: () => {
          if (used) return
          used = true
          return prepareRetry({ ...task, apiModel: model }, partial, quote.price_version)
        },
      })
      return
    }

    // 沿用原任务透明方式，模型不再支持原生透明时使用客户端抠图。
    const transparent = getTransparentTaskFields(normalizeTaskParams(params), task.prompt.trim(), Boolean(task.nativeTransparent && quote.transparent))
    const id = crypto.randomUUID()
    const next: TaskRecord = {
      // 各标签页为同一原作品创建的首轮补图共用请求号，交给后端按账号去重。
      id, requestId: partial ? `supplement:${task.id}` : id,
      source: task.source, prompt: task.prompt, apiModel: model,
      ...(partial ? { supplementFor: task.id } : {}),
      params: transparent.params,
      gouoPriceVersion: quote.price_version,
      gouoPriceCNY: getImagePrice(quote, { ...transparent.params, n: 1 }),
      inputImageIds: [...task.inputImageIds],
      maskTargetImageId: task.maskTargetImageId ?? null,
      maskImageId: task.maskImageId ?? null,
      transparentOutput: transparent.transparentOutput,
      transparentPrompt: transparent.transparentPrompt,
      nativeTransparent: transparent.nativeTransparent,
      outputImages: [], status: 'running', error: null,
      createdAt: Date.now(), finishedAt: null, elapsed: null,
    }
    await putTask(next)
    if (!isStorageScopeCurrent()) throw new Error('账号已切换，请刷新页面')
    const state = useStore.getState()
    state.setTasks([next, ...state.tasks])
    void executeTask(id)
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    pending.delete(original.id)
  }
}
