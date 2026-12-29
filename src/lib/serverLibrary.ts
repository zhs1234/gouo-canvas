import type { FavoriteCollection, StoredImage, TaskParams, TaskRecord } from '../types'
import { serverLibraryGate } from './serverLibraryGate'
import { cacheImage, purgeLocalTasks, useStore } from '../store'
import {
  deleteCloudAssetMapItems,
  getCloudAssetMapItem,
  getCloudMeta,
  getImage,
  putCloudAssetMapItem,
  putCloudMeta,
  putImage,
  putTask,
} from './db'
import { blobToDataUrl } from './dataUrl'
import { dataUrlToBlob } from './canvasImage'
import { removeKeyedBackgroundFromDataUrl } from './transparentImage'
import {
  backendRequest,
  fetchCloudAssetContent,
  getCloudStorage,
  GouoAssetMissingError,
  getLoadedTrashRetentionMs,
  refreshBackendStatus,
  hideCloudCollection,
  listCloudCollections,
  listCloudTasks,
  patchCloudTaskMeta,
  putCloudCollection,
  putCloudTask,
  setCloudFavorite,
  setCloudTaskHidden,
  uploadCloudAsset,
  type GouoCloudAsset,
  type GouoCloudTask,
  type GouoCloudTaskAsset,
} from './gouoBackend'
import { isStorageScopeCurrent } from './storageScope'
import { useCanvasStore } from '../stores/canvasStore'

// 作品以服务端为准：图片在生成时由服务端直接保存，浏览器只缓存，不再排队上传或双向合并。
let refreshing: Promise<void> | null = null
let lastRefreshAt = 0
// 清空本地任务时递增；按旧游标进行中的读取不再写回游标
let cursorGeneration = 0
let refreshingGeneration = 0
// 服务端数据写回本地时不能再触发收藏/收藏夹的修改请求。
let applyingServer = false

export function isServerLibraryEnabled() {
  return serverLibraryGate.enabled
}

function showError(message: string, err: unknown) {
  console.warn(message, err)
  useStore.getState().showToast(`${message}：${err instanceof Error ? err.message : String(err)}`, 'error')
}

async function hashBlob(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(digest)).map((value) => value.toString(16).padStart(2, '0')).join('')
}

function mapAsset(localImageId: string, asset: GouoCloudAsset, derive?: 'transparent') {
  return putCloudAssetMapItem({ localImageId, cloudAssetId: asset.id, contentUrl: asset.content_url, sha256: asset.sha256, mimeType: asset.mime_type, derive, updatedAt: Date.now() })
}

export async function uploadImage(imageId: string): Promise<GouoCloudAsset> {
  if (!isStorageScopeCurrent()) throw new Error('账号已切换')
  const mapped = await getCloudAssetMapItem(imageId)
  if (mapped?.mimeType && !mapped.derive) {
    return { id: mapped.cloudAssetId, client_image_id: imageId, sha256: mapped.sha256, mime_type: mapped.mimeType, file_size: 0, content_url: mapped.contentUrl }
  }
  const image = await getImage(imageId)
  if (!image?.dataUrl) throw new Error(`本地图片 ${imageId} 不存在`)
  const blob = await dataUrlToBlob(image.dataUrl)
  const asset = await uploadCloudAsset(blob, imageId, await hashBlob(blob))
  if (!isStorageScopeCurrent()) throw new Error('账号已切换')
  await mapAsset(imageId, asset)
  return asset
}

export async function downloadAsset(asset: GouoCloudAsset, imageId: string): Promise<StoredImage> {
  const existing = await getImage(imageId)
  if (existing) return existing
  const blob = await fetchCloudAssetContent(asset)
  if (asset.sha256 && await hashBlob(blob) !== asset.sha256) throw new Error('云端图片校验失败，请重试或联系管理员恢复原图')
  const image: StoredImage = { id: imageId, dataUrl: await blobToDataUrl(blob, asset.mime_type), createdAt: Date.now(), source: 'generated', width: asset.width, height: asset.height }
  if (!isStorageScopeCurrent()) throw new Error('账号已切换')
  await putImage(image)
  cacheImage(imageId, image.dataUrl)
  return image
}

// 本地没有的作品图片按需从服务端取回；透明背景作品用原图重新去除背景。
export async function fetchServerImage(imageId: string) {
  const mapped = await getCloudAssetMapItem(imageId)
  if (!mapped) return undefined
  const asset: GouoCloudAsset = { id: mapped.cloudAssetId, sha256: mapped.sha256, mime_type: mapped.mimeType || '', file_size: 0, content_url: mapped.contentUrl }
  if (!mapped.derive) return (await downloadAsset(asset, imageId)).dataUrl
  const original = await fetchCloudAssetContent(asset)
  const dataUrl = await removeKeyedBackgroundFromDataUrl(await blobToDataUrl(original, asset.mime_type))
  if (!isStorageScopeCurrent()) throw new Error('账号已切换')
  await putImage({ id: imageId, dataUrl, createdAt: Date.now(), source: 'generated' })
  cacheImage(imageId, dataUrl)
  return dataUrl
}

function getTaskResultMeta(task: TaskRecord) {
  return {
    source: task.source,
    requestId: task.requestId,
    supplementFor: task.supplementFor,
    gouoPriceVersion: task.gouoPriceVersion,
    gouoPriceCNY: task.gouoPriceCNY,
    actualParams: task.actualParams,
    actualParamsByImage: task.actualParamsByImage,
    revisedPromptByImage: task.revisedPromptByImage,
    transparentOutput: task.transparentOutput,
    transparentPrompt: task.transparentPrompt,
    nativeTransparent: task.nativeTransparent,
    transparentOutputImageIds: task.transparentOutput ? task.outputImages : undefined,
    outputErrors: task.outputErrors,
    elapsed: task.elapsed,
  }
}

function outputPositions(count: number, errors: TaskRecord['outputErrors']) {
  const failed = new Set(errors?.map((item) => item.requestIndex))
  return Array.from({ length: count + failed.size }, (_, index) => index).filter((index) => !failed.has(index))
}

async function serverTaskToLocal(task: GouoCloudTask): Promise<TaskRecord> {
  const meta = task.result_meta || {}
  const ids = (role: GouoCloudTaskAsset['role']) => task.assets
    .filter((link) => link.role === role)
    .sort((a, b) => a.position - b.position)
    .map((link) => link.client_image_id || `cloud-${link.asset_id}`)
  for (const link of task.assets) await mapAsset(link.client_image_id || `cloud-${link.asset_id}`, link.asset)
  const originals = task.assets.filter((link) => link.role === 'output').sort((a, b) => a.position - b.position)
  const outputs = originals.map((link) => link.client_image_id || `cloud-${link.asset_id}`)
  const errors = Array.isArray(meta.outputErrors) ? meta.outputErrors as NonNullable<TaskRecord['outputErrors']> : []
  const n = Number(task.params?.n)
  const positions = new Set(originals.map((link) => link.position))
  // 旧版整条上传曾将成功图连续编号。只有云端多出结果且原序号能完整对齐时，才清除下载失败标记。
  const recovered = errors.length > 0 && outputs.length + errors.length > n && Number.isInteger(n) && n <= 10 &&
    positions.size === outputs.length && originals.every(({ position }) => Number.isInteger(position) && position >= 0 && position < n) &&
    errors.every((item) => item && Number.isInteger(item.requestIndex) && item.requestIndex >= 0 && item.requestIndex < n) &&
    new Set(errors.map((item) => item.requestIndex)).size === errors.length &&
    new Set([...positions, ...errors.map((item) => item.requestIndex)]).size === n
  const remaining = recovered ? errors.filter((item) => !positions.has(item.requestIndex)) : errors
  const transparent = Boolean(meta.transparentOutput)
  const transparentIds = Array.isArray(meta.transparentOutputImageIds) ? meta.transparentOutputImageIds as string[] : []
  const oldPositions = recovered ? outputPositions(n - errors.length, errors) : null
  const outputImages = transparent ? outputs.map((id, index) => {
    const oldIndex = oldPositions ? oldPositions.indexOf(originals[index].position) : index
    return transparentIds[oldIndex] || `${id}~transparent`
  }) : outputs
  if (transparent) {
    for (const [index, id] of outputImages.entries()) await mapAsset(id, originals[index].asset, 'transparent')
  }
  return {
    id: task.client_task_id,
    prompt: task.prompt,
    source: meta.source && typeof meta.source === 'object' && ['generate', 'canvas', 'agent'].includes(String((meta.source as Record<string, unknown>).kind)) ? meta.source as TaskRecord['source'] : undefined,
    requestId: typeof meta.requestId === 'string' ? meta.requestId : task.client_task_id,
    supplementFor: typeof meta.supplementFor === 'string' ? meta.supplementFor : undefined,
    params: task.params as unknown as TaskParams,
    apiModel: task.model,
    gouoPriceVersion: typeof meta.gouoPriceVersion === 'string' ? meta.gouoPriceVersion : undefined,
    gouoPriceCNY: typeof meta.gouoPriceCNY === 'number' && meta.gouoPriceCNY > 0 ? meta.gouoPriceCNY : undefined,
    actualParams: recovered ? { ...(meta.actualParams as TaskRecord['actualParams']), n: outputs.length } : meta.actualParams as TaskRecord['actualParams'],
    actualParamsByImage: meta.actualParamsByImage as TaskRecord['actualParamsByImage'],
    revisedPromptByImage: meta.revisedPromptByImage as TaskRecord['revisedPromptByImage'],
    transparentOutput: transparent,
    transparentPrompt: typeof meta.transparentPrompt === 'string' ? meta.transparentPrompt : undefined,
    nativeTransparent: meta.nativeTransparent === true || undefined,
    inputImageIds: ids('input'),
    maskTargetImageId: ids('mask_target')[0] || null,
    maskImageId: ids('mask')[0] || null,
    outputImages,
    transparentOriginalImages: transparent ? outputs : undefined,
    outputErrors: remaining.length ? remaining : undefined,
    status: task.status,
    error: task.error_message || null,
    createdAt: task.client_created_at || task.created_at,
    finishedAt: task.finished_at || null,
    elapsed: typeof meta.elapsed === 'number' ? meta.elapsed : null,
    isFavorite: Boolean(task.favorite_collection_ids?.length),
    favoriteCollectionIds: task.favorite_collection_ids || [],
    cloudId: task.id,
    cloudHiddenAt: task.hidden_at || undefined,
  }
}

// 生成这些图片的设备保留本地图片编号，只补上服务端信息，避免重新下载。
function mergeWithLocal(local: TaskRecord | undefined, server: TaskRecord): TaskRecord {
  if (!local) return server
  const stale = local.outputImages.length + (local.outputErrors?.length ?? 0) > local.params.n
  const keep = <T,>(a: T[] | undefined, b: T[] | undefined) => (a?.length && a.length === b?.length ? a : b)
  const defined = Object.fromEntries(Object.entries(server).filter(([, value]) => value !== undefined))
  return {
    ...local,
    ...defined,
    cloudHiddenAt: server.cloudHiddenAt,
    outputErrors: server.outputErrors ?? (server.outputImages.length >= local.params.n ? undefined : local.outputErrors),
    outputImages: stale && server.transparentOutput ? server.outputImages : keep(local.outputImages, server.outputImages) ?? [],
    transparentOriginalImages: keep(local.transparentOriginalImages, server.transparentOriginalImages),
    inputImageIds: keep(local.inputImageIds, server.inputImageIds) ?? [],
    maskImageId: local.maskImageId ?? server.maskImageId,
    maskTargetImageId: local.maskTargetImageId ?? server.maskTargetImageId,
  }
}

// 返回因本地仍在生成而没有合并的任务 ID
function applyServerTasks(serverTasks: TaskRecord[]) {
  const skipped = new Set<string>()
  if (!serverTasks.length || !isStorageScopeCurrent()) return skipped
  const state = useStore.getState()
  const pending = new Map(serverTasks.map((task) => [task.id, task]))
  const changed: TaskRecord[] = []
  const next = state.tasks.map((local) => {
    const server = pending.get(local.id)
    if (!server) return local
    pending.delete(local.id)
    // 正在生成的任务以本地进度为准，完成后会再次读取。
    if (local.status === 'running') {
      skipped.add(local.id)
      return local
    }
    const merged = mergeWithLocal(local, server)
    changed.push(merged)
    return merged
  })
  for (const task of pending.values()) {
    next.push(task)
    changed.push(task)
  }
  applyingServer = true
  try {
    state.setTasks(next)
  } finally {
    applyingServer = false
  }
  for (const task of changed) void putTask(task)
  return skipped
}

// 旧版本可能已把同一位置同时记为成功和失败，增量同步不会再下发未变更的作品。
export async function refreshBatchOutputs(task: TaskRecord) {
  if (!serverLibraryGate.enabled || !task.cloudId) return task
  const cloud = await backendRequest<GouoCloudTask>(`/api/gouo/tasks/${encodeURIComponent(task.cloudId)}`)
  if (cloud.client_task_id !== task.id || cloud.id !== task.cloudId || cloud.hidden_at || !isStorageScopeCurrent()) {
    throw new Error('作品已变化，请重新打开后再试')
  }
  const server = await serverTaskToLocal(cloud)
  const current = useStore.getState().tasks.find((item) => item.id === task.id)
  if (current !== task || server.outputImages.length < current.outputImages.length || server.params.n !== current.params.n) {
    throw new Error('作品已变化，请重新打开后再试')
  }
  applyServerTasks([server])
  return useStore.getState().tasks.find((item) => item.id === task.id) ?? task
}

// 服务端按更新时间倒序返回，读到上次已见过的记录即可停止；首次登录读取全部。
async function loadTasks(hidden: boolean) {
  const key = hidden ? 'tasks:hidden:seen' : 'tasks:seen'
  const generation = cursorGeneration
  const seen = await getCloudMeta<number>(key) || 0
  let cursor = ''
  let newest = seen
  const loaded: TaskRecord[] = []
  const updatedAt = new Map<string, number>()
  do {
    const page = await listCloudTasks(hidden, cursor)
    let reachedSeen = false
    for (const task of page.data) {
      if (task.updated_at <= seen) {
        reachedSeen = true
        break
      }
      newest = Math.max(newest, task.updated_at)
      const local = await serverTaskToLocal(task)
      updatedAt.set(local.id, task.updated_at)
      loaded.push(local)
    }
    cursor = reachedSeen ? '' : page.next_cursor
  } while (cursor)
  if (generation !== cursorGeneration) return
  // 本地还在生成而没合并的任务：游标停在它之前，下次再读。否则页面刷新、本地标成中断后，
  // 服务端已扣费的结果在这台设备上再也读不到
  for (const id of applyServerTasks(loaded)) newest = Math.min(newest, (updatedAt.get(id) ?? newest + 1) - 1)
  await putCloudMeta(key, newest)
}

async function loadCollections() {
  // 在读取服务端列表之前取已同步记录：读取期间新建并刚写到服务端的收藏夹不在这份列表里，
  // 若用之后的记录判断，会被当成其他设备已彻底删除而丢掉
  const synced = new Set(await getCloudMeta<string[]>('collections:seen') || [])
  const remote = await listCloudCollections()
  const remoteIds = new Set(remote.map((item) => item.id))
  const visible: FavoriteCollection[] = remote.filter((item) => !item.hidden_at).map((item) => ({ id: item.id, name: item.name, createdAt: item.created_at, updatedAt: item.updated_at }))
  // 只在本地创建、尚未写到服务端的收藏夹补交上去；上次同步时服务端有、现在没有的，是在其他设备删除后已被彻底清除，不能重新创建
  const localOnly = useStore.getState().favoriteCollections.filter((item) => !remoteIds.has(item.id) && !synced.has(item.id))
  for (const item of localOnly) await putCloudCollection(item.id, item.name)
  await putCloudMeta('collections:seen', [...remoteIds, ...localOnly.map((item) => item.id)])
  applyingServer = true
  try {
    // 重新读取本地列表：等待网络期间新建的收藏夹也不在服务端，不能用开头的快照把它覆盖掉
    useStore.getState().setFavoriteCollections([...visible, ...useStore.getState().favoriteCollections.filter((item) => !remoteIds.has(item.id) && !synced.has(item.id))])
  } finally {
    applyingServer = false
  }
}

// 本地清空任务后从头拉取云端作品，否则游标停在已见过的位置，旧作品不会再下载
export async function resetServerTaskCursors() {
  cursorGeneration++
  await putCloudMeta('tasks:seen', 0)
  await putCloudMeta('tasks:hidden:seen', 0)
}

export function refreshServerLibrary(): Promise<void> {
  if (!serverLibraryGate.enabled) return Promise.resolve()
  // 进行中的读取用的是重置前的游标，结束后再从头读一次
  if (refreshing) return refreshingGeneration === cursorGeneration ? refreshing : refreshing.then(() => refreshServerLibrary())
  lastRefreshAt = Date.now()
  refreshingGeneration = cursorGeneration
  refreshing = (async () => {
    try {
      await loadCollections()
      await loadTasks(false)
      await loadTasks(true)
      // 回收站中的作品到期后彻底删除，与服务端清理保持一致；保留期未知时不清理
      await refreshBackendStatus()
      const retention = getLoadedTrashRetentionMs()
      const expired = retention ? useStore.getState().tasks.filter((task) => task.cloudHiddenAt && task.cloudHiddenAt < Date.now() - retention) : []
      if (expired.length) await purgeLocalTasks(expired.map((task) => task.id))
    } catch (err) {
      showError('读取云端作品失败', err)
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

function installSubscriptions() {
  let previousTasks = useStore.getState().tasks
  let previousCollections = useStore.getState().favoriteCollections
  useStore.subscribe((state) => {
    if (state.favoriteCollections !== previousCollections) {
      const before = new Map(previousCollections.map((item) => [item.id, item]))
      const after = new Map(state.favoriteCollections.map((item) => [item.id, item]))
      previousCollections = state.favoriteCollections
      if (!applyingServer) {
        for (const item of after.values()) {
          if (before.get(item.id)?.name === item.name) continue
          // 上传成功即记为服务端已有，之后在别处删除并清除时不会被当成本地新建而补交
          putCloudCollection(item.id, item.name)
            .then(async () => putCloudMeta('collections:seen', [...new Set([...(await getCloudMeta<string[]>('collections:seen') || []), item.id])]))
            .catch((err) => showError('收藏夹未能保存到服务器', err))
        }
        for (const id of before.keys()) {
          if (!after.has(id)) hideCloudCollection(id).catch((err) => showError('收藏夹未能从服务器删除', err))
        }
      }
    }
    if (state.tasks === previousTasks) return
    const before = new Map(previousTasks.map((task) => [task.id, task]))
    previousTasks = state.tasks
    if (applyingServer) return
    for (const task of state.tasks) {
      const old = before.get(task.id)
      if (!task.cloudId || !old || old === task) continue
      const was = new Set(old.favoriteCollectionIds ?? [])
      const now = new Set(task.favoriteCollectionIds ?? [])
      for (const id of now) if (!was.has(id)) setCloudFavorite(id, task.id, true).catch((err) => showError('收藏未能保存到服务器', err))
      for (const id of was) if (!now.has(id)) setCloudFavorite(id, task.id, false).catch((err) => showError('取消收藏未能保存到服务器', err))
    }
  })
  window.addEventListener('focus', () => {
    if (Date.now() - lastRefreshAt > 60_000) void refreshServerLibrary()
  })
}

// 启动时可能被调用两次（开发模式下 effect 会执行两遍）；共用同一次启动，避免并发拉取文档互相冲突
let starting: Promise<void> | undefined
export function startServerLibrary() {
  starting ??= startOnce().finally(() => {
    // 未启用云同步或启动失败时不会再拉取文档，画布页不必继续等待
    useCanvasStore.setState({ documentsPulled: true })
    if (!serverLibraryGate.enabled) starting = undefined
  })
  return starting
}

async function startOnce() {
  if (serverLibraryGate.enabled) return
  try {
    if (!(await getCloudStorage()).enabled) return
  } catch (err) {
    showError('无法读取云端作品库状态', err)
    return
  }
  serverLibraryGate.enabled = true
  installSubscriptions()
  await refreshServerLibrary()
  const { startServerDocuments } = await import('./serverDocuments')
  await startServerDocuments()
}

// 整条作品（含图片）上传，用于服务端没有保存到的作品和旧的本地作品。
async function uploadTask(task: TaskRecord) {
  const links: Array<{ imageId: string; role: GouoCloudTaskAsset['role']; position: number }> = []
  task.inputImageIds.forEach((imageId, position) => links.push({ imageId, role: 'input', position }))
  if (task.maskTargetImageId) links.push({ imageId: task.maskTargetImageId, role: 'mask_target', position: 0 })
  if (task.maskImageId) links.push({ imageId: task.maskImageId, role: 'mask', position: 0 })
  const outputs = task.transparentOriginalImages?.length ? task.transparentOriginalImages : task.outputImages
  const positions = outputPositions(outputs.length, task.outputErrors)
  outputs.forEach((imageId, index) => links.push({ imageId, role: 'output', position: positions[index] }))
  if (links.length > 32) throw new Error(`作品包含 ${links.length} 张图片，超过单个作品 32 张的上限`)
  const assets = []
  for (const link of links) {
    const asset = await uploadImage(link.imageId)
    assets.push({ asset_id: asset.id, role: link.role, position: link.position, client_image_id: link.imageId })
  }
  return putCloudTask(task.id, {
    schema_version: 1,
    status: task.status,
    prompt: task.prompt,
    model: task.apiModel || useStore.getState().settings.model,
    operation: task.maskImageId || task.inputImageIds.length ? 'edit' : 'generation',
    params: task.params,
    result_meta: getTaskResultMeta(task),
    error_message: task.error || '',
    client_created_at: task.createdAt,
    finished_at: task.finishedAt || 0,
    assets,
    collection_ids: (task.favoriteCollectionIds ?? []).filter((id) => useStore.getState().favoriteCollections.some((item) => item.id === id)),
  }).catch(async (err) => {
    // 服务端已清除的图片：忘掉本地记录的映射，下次重试时重新上传
    if (err instanceof GouoAssetMissingError) await deleteCloudAssetMapItems(links.map((link) => link.imageId))
    throw err
  })
}

function markSaved(taskId: string, cloud: GouoCloudTask) {
  const state = useStore.getState()
  const task = state.tasks.find((item) => item.id === taskId)
  if (!task) return
  const updated = { ...task, cloudId: cloud.id }
  applyingServer = true
  try {
    state.setTasks(state.tasks.map((item) => (item.id === taskId ? updated : item)))
  } finally {
    applyingServer = false
  }
  void putTask(updated)
  for (const link of cloud.assets) if (link.client_image_id) void mapAsset(link.client_image_id, link.asset)
}

// 生成完成后补充服务端无法得知的信息；服务端未能保存图片时由浏览器整条上传兜底。
export async function recordServerTask(taskId: string) {
  if (!serverLibraryGate.enabled) return
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = useStore.getState().tasks.find((item) => item.id === taskId)
    if (!task || task.status !== 'done' || !task.outputImages.length || !isStorageScopeCurrent()) return
    try {
      const outputs = task.transparentOriginalImages?.length ? task.transparentOriginalImages : task.outputImages
      // 并发批量中失败的请求不产出图片，服务端按原请求序号保存：成功图片依次对应未失败的序号。
      const positions = outputPositions(outputs.length, task.outputErrors)
      const meta = {
        prompt: task.prompt,
        params: task.params as unknown as Record<string, unknown>,
        result_meta: getTaskResultMeta(task),
        client_created_at: task.createdAt,
        client_image_ids: {
          output: outputs,
          input: task.inputImageIds,
          ...(task.maskImageId ? { mask: [task.maskImageId] } : {}),
        },
        ...(task.outputErrors?.length && positions.length === outputs.length ? { client_image_positions: { output: positions } } : {}),
        collection_ids: task.favoriteCollectionIds ?? [],
      }
      const cloud = await patchCloudTaskMeta(task.id, meta).catch(async (err) => {
        if (!/作品不存在|HTTP 404/.test(err instanceof Error ? err.message : String(err))) throw err
        return uploadTask(task)
      })
      markSaved(taskId, cloud)
      return
    } catch (err) {
      if (attempt === 2) showError('作品未能保存到服务器，已保留在本地', err)
      else await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)))
    }
  }
}

export async function hideServerTask(task: TaskRecord) {
  await setCloudTaskHidden(task.cloudId ?? task.id, true)
  const state = useStore.getState()
  state.setTasks(state.tasks.map((item) => (item.id === task.id ? { ...item, cloudHiddenAt: Date.now() } : item)))
  const updated = useStore.getState().tasks.find((item) => item.id === task.id)
  if (updated) await putTask(updated)
}

export async function restoreServerTask(task: TaskRecord) {
  await setCloudTaskHidden(task.cloudId ?? task.id, false)
  const state = useStore.getState()
  state.setTasks(state.tasks.map((item) => (item.id === task.id ? { ...item, cloudHiddenAt: undefined } : item)))
  const updated = useStore.getState().tasks.find((item) => item.id === task.id)
  if (updated) await putTask(updated)
}

// 把只存在于这台设备的旧作品上传到账户，返回成功与失败数量。
export async function importLocalTasks(onProgress?: (done: number, total: number) => void) {
  const tasks = useStore.getState().tasks.filter((task) => !task.cloudId && task.status === 'done' && task.outputImages.length > 0)
  let failed = 0
  for (const [index, task] of tasks.entries()) {
    try {
      markSaved(task.id, await uploadTask(task))
    } catch (err) {
      failed++
      console.warn('导入本地作品失败', task.id, err)
    }
    onProgress?.(index + 1, tasks.length)
  }
  return { total: tasks.length, failed }
}
