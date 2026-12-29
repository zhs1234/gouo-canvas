import type { TaskParams } from '../types'
import { getLoadedStorageUserId } from './storageScope'
import { getSizeTier, type SizeTier } from './size'

interface BackendEnvelope<T> {
  success: boolean
  message?: string
  code?: string
  data?: T
}

export interface GouoUser {
  id: number
  username: string
  display_name?: string
  email?: string
  avatar_url?: string
  quota?: number
  used_quota?: number
  request_count?: number
  created_time?: number
  balance_cny?: number
  used_cny?: number
  quota_cny_rate?: number
  image_price_cny?: number
  // 管理员为 10 及以上，root 为 100
  role?: number
}

interface RegisterInput {
  username: string
  password: string
  email?: string
  verificationCode?: string
  turnstileToken?: string
}

export interface GouoUsageLog {
  created_at: number
  type: number
  content?: string
  model_name?: string
  quota?: number
  request_time?: number
  metadata?: Record<string, unknown>
}


export interface GouoImageModel {
  id: string
  name: string
  price_cny: number
  price_version: string
  reference: boolean
  mask: boolean
  max_outputs: number
  quota: number
  // 后台设置的默认模型（未设置或不可用时为目录第一个）
  default?: boolean
  // 后台填写的一句话说明；name 是后台设置的显示名称，未设置时为模型 ID
  description?: string
  // 后台开放的分辨率档位（缺省表示只能用自动尺寸）、可选画质和最多参考图张数（缺省表示不限）；服务端同样校验
  sizes?: SizeTier[]
  qualities?: string[]
  max_inputs?: number
  // 价格系数：单张价 = price_cny × 档位系数 × 画质系数，缺省的键按 1；旧服务端不返回
  tier_ratios?: Partial<Record<SizeTier, number>>
  quality_ratios?: Partial<Record<string, number>>
  // 模型原生支持透明背景，不需要客户端抠图
  transparent?: boolean
}

export class GouoPriceChangedError extends Error {
  constructor(public quote: GouoImageModel) {
    super('模型价格或能力已更新，请核对模型价格后重新提交')
  }
}

export class GouoRateLimitError extends Error {
  constructor(public retryAt: number) {
    super('请求过于频繁，请稍后重试')
  }
}

function checkRateLimit(response: Response) {
  if (response.status !== 429) return
  const value = response.headers.get('Retry-After')
  const seconds = value?.trim() ? Number(value) : NaN
  const date = value ? Date.parse(value) : NaN
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - Date.now() : 180_000
  throw new GouoRateLimitError(Date.now() + Math.max(1000, delay))
}

// 价格系数缺省或为 null 时视为没有系数；有值时必须是对象且每个系数为正数
function isRatioMap(value: unknown) {
  if (value == null) return true
  return typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((ratio) => typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0)
}

export async function getImageModels(): Promise<GouoImageModel[]> {
  if (!backendToken) await createBackendSettings()
  let data: unknown
  try {
    data = await backendRequest<unknown>('/api/gouo/models', { headers: { 'X-Gouo-Token': backendToken } })
  } catch (err) {
    if (!isInvalidBackendTokenError(err)) throw err
    await createBackendSettings(true)
    data = await backendRequest<unknown>('/api/gouo/models', { headers: { 'X-Gouo-Token': backendToken } })
  }
  if (!Array.isArray(data) || data.some((entry) => !entry || typeof entry.id !== 'string' || typeof entry.name !== 'string' || typeof entry.price_version !== 'string' || !Number.isFinite(entry.price_cny) || entry.price_cny <= 0 || typeof entry.reference !== 'boolean' || typeof entry.mask !== 'boolean' || !Number.isInteger(entry.max_outputs) || entry.max_outputs < 1 || !isRatioMap(entry.tier_ratios) || !isRatioMap(entry.quality_ratios) || (entry.transparent != null && typeof entry.transparent !== 'boolean'))) {
    throw new Error('图片模型目录格式无效')
  }
  cachedImageModels = data as GouoImageModel[]
  imageModelListeners.forEach((listener) => listener())
  return cachedImageModels
}

// 最近一次读取的模型目录，供输入栏按所选模型限定尺寸、画质和参考图张数
let cachedImageModels: GouoImageModel[] = []
const imageModelListeners = new Set<() => void>()

export function getCachedImageModels() {
  return cachedImageModels
}

export function subscribeImageModels(listener: () => void) {
  imageModelListeners.add(listener)
  return () => { imageModelListeners.delete(listener) }
}

export function isLowModerationAllowed() {
  return cachedStatus?.gouo_allow_low_moderation === true
}

// 模型可选的画质，从低到高排列。后台没限定画质时只开放 low/medium/high，超高和极致成本高，必须由后台显式开放；
// 自动画质可能被上游选成高画质，只在开放高画质时提供
export function getModelQualityOptions(model?: GouoImageModel): TaskParams['quality'][] {
  const allowed = model?.qualities?.length ? model.qualities : ['low', 'medium', 'high']
  return (['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const).filter((quality) => allowed.includes(quality === 'auto' ? 'high' : quality))
}

// 单次请求的预计价格，与服务端计费一致：自动尺寸按 1K 档、自动画质按高画质计，缺省的系数按 1
export function getImagePrice(model: GouoImageModel, params: { size?: string; quality?: string; n?: number }) {
  const tier = !params.size || params.size === 'auto' ? '1K' : getSizeTier(params.size)
  const quality = !params.quality || params.quality === 'auto' ? 'high' : params.quality
  return model.price_cny * ((tier && model.tier_ratios?.[tier]) || 1) * (model.quality_ratios?.[quality] || 1) * (params.n ?? 1)
}

// 与服务端的参数校验一致：尺寸、画质和参考图张数不能超出后台为模型限定的范围
export function getImageParamIssue(model: GouoImageModel, params: Pick<TaskParams, 'size' | 'quality' | 'moderation'>, inputCount: number) {
  if (params.size !== 'auto' && !model.sizes?.includes(getSizeTier(params.size)!)) return '此模型不支持该分辨率，请选择自动尺寸或已开放的分辨率'
  if (!getModelQualityOptions(model).includes(params.quality)) {
    return params.quality === 'auto' ? '此模型不开放自动画质，请选择具体画质' : '此模型不开放所选画质，请重新选择'
  }
  if (params.moderation === 'low' && !isLowModerationAllowed()) return '运营方未开放宽松审核'
  if (model.max_inputs && inputCount > model.max_inputs) return `此模型最多使用 ${model.max_inputs} 张参考图`
  return ''
}

// 用户没有手动选过模型、或选的模型已不在目录里时，使用后台标出的默认模型，管理员改默认模型后对这些用户生效
export function resolveBackendModel(models: GouoImageModel[], current: string, userSelected: boolean) {
  const selected = models.find((entry) => entry.id === current)
  if (selected && userSelected) return selected
  return models.find((entry) => entry.default) ?? selected ?? models[0]
}

export async function getImageModelQuote(id: string, inputCount: number, hasMask: boolean, n: number, version?: string, params?: Pick<TaskParams, 'size' | 'quality' | 'moderation'>): Promise<GouoImageModel> {
  const models = await getImageModels()
  const model = models.find((entry) => entry.id === id)
  if (!model) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('gouo-models-refresh'))
    throw new Error('所选模型已不可用，请重新选择模型')
  }
  if ((inputCount > 0 && !model.reference) || (hasMask && !model.mask)) throw new Error('此模型不支持当前编辑操作，请重新选择模型')
  if (!Number.isInteger(n) || n < 1 || n > getMaxTaskImages()) throw new Error(`图片总数量必须为 1 到 ${getMaxTaskImages()} 的整数`)
  const issue = params ? getImageParamIssue(model, params, inputCount) : ''
  if (issue) throw new Error(issue)
  if (!version || version !== model.price_version) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('gouo-models-refresh'))
    throw new GouoPriceChangedError(model)
  }
  return model
}

interface GouoUsageLogPage {
  data: GouoUsageLog[]
  page: number
  size: number
  total_count: number
}

export interface GouoBackendStatus {
  turnstile_check?: boolean
  turnstile_site_key?: string
  email_service?: boolean
  email_verification?: boolean
  gouo_cloud_library?: boolean
  gouo_redemption_help?: string
  gouo_support_contact?: string
  gouo_topup_url?: string
  gouo_notice?: string
  register_enabled?: boolean
  password_login?: boolean
  gouo_canvas_enabled?: boolean
  gouo_agent_enabled?: boolean
  gouo_max_images?: number
  gouo_trash_retention_days?: number
  gouo_max_upload_bytes?: number
  gouo_max_request_bytes?: number
  gouo_allow_low_moderation?: boolean
  // 余额低于这么多积分时顶栏标出余额不足，0 表示只在用尽时标出
  gouo_balance_remind_points?: number
  gouo_skills_enabled?: boolean
  gouo_skill_import?: boolean
  gouo_skill_github_import?: boolean
  // 在线充值：开关、积分包和自定义金额范围，由 lib/topup 校验后使用
  gouo_online_topup?: boolean
  gouo_topup_packages?: unknown
  gouo_topup_custom?: unknown
}

export interface GouoCloudStorage {
  enabled: boolean
  used_bytes: number
  quota_bytes: number
  remaining_bytes: number
  asset_count: number
}

export interface GouoCloudAsset {
  id: string
  client_image_id?: string
  sha256: string
  mime_type: string
  file_size: number
  width?: number
  height?: number
  original_name?: string
  content_url: string
  deduplicated?: boolean
}

export interface GouoCloudTaskAsset {
  asset_id: string
  role: 'input' | 'mask_target' | 'mask' | 'output' | 'thumbnail' | 'partial' | 'transparent_original'
  position: number
  client_image_id: string
  asset: GouoCloudAsset
}

export interface GouoCloudTask {
  id: string
  client_task_id: string
  schema_version: number
  status: 'done' | 'error'
  prompt: string
  model: string
  operation: 'generation' | 'edit' | 'variation'
  params: Record<string, unknown>
  result_meta: Record<string, unknown>
  error_message?: string
  client_created_at: number
  finished_at?: number
  created_at: number
  updated_at: number
  hidden_at?: number
  assets: GouoCloudTaskAsset[]
  favorite_collection_ids?: string[]
}

interface GouoCloudCollection {
  id: string
  name: string
  created_at: number
  updated_at: number
  hidden_at?: number
}

interface GouoCloudTaskMeta {
  prompt?: string
  params?: Record<string, unknown>
  result_meta?: Record<string, unknown>
  client_created_at?: number
  client_image_ids?: Partial<Record<GouoCloudTaskAsset['role'], string[]>>
  client_image_positions?: Partial<Record<GouoCloudTaskAsset['role'], number[]>>
  collection_ids?: string[]
}


const configuredBaseUrl = (import.meta.env.VITE_GOUO_BACKEND_URL ?? '').trim().replace(/\/+$/, '')
let backendToken = ''

function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${configuredBaseUrl}${normalizedPath}`
}

// 告诉后端本页面加载的是哪个账号的本地数据；会话已在其他页面切换账号时，后端会拒绝请求。
function accountHeaders(): Record<string, string> {
  const userId = getLoadedStorageUserId()
  return userId ? { 'X-Gouo-User': userId } : {}
}

function requestInit(init?: RequestInit): RequestInit {
  return {
    ...init,
    cache: 'no-store',
    credentials: 'include',
    headers: {
      ...accountHeaders(),
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  }
}

async function parseEnvelope<T>(response: Response, requireData: boolean): Promise<T> {
  checkRateLimit(response)
  let payload: BackendEnvelope<T>
  try {
    payload = await response.json() as BackendEnvelope<T>
  } catch {
    throw new Error(`服务返回了无法识别的响应（HTTP ${response.status}）`)
  }

  if (response.status === 409 && (payload.data as { code?: string } | undefined)?.code === 'account_mismatch') {
    // 刷新后登录检查会切换到当前账号的本地空间
    backendToken = ''
    window.location.reload()
    throw new Error(payload.message || '当前登录账号已切换，请刷新页面')
  }
  if (response.status === 409) throw new GouoConflictError(payload.message || '云端版本冲突', payload.data)
  if (payload.code === 'asset_not_owned') throw new GouoAssetMissingError(payload.message || '云端图片已不存在')
  if (!response.ok || !payload.success || (requireData && payload.data === undefined)) {
    throw new Error(payload.message || `请求失败（HTTP ${response.status}）`)
  }
  return payload.data as T
}

export async function backendRequest<T>(path: string, init?: RequestInit): Promise<T> {
  try {
    const response = await fetch(apiUrl(path), requestInit(init))
    return await parseEnvelope<T>(response, true)
  } catch (error) {
    if (error instanceof TypeError) throw new Error('无法连接光构服务，请检查后端地址或稍后重试')
    throw error
  }
}

async function backendAction(path: string, body?: Record<string, unknown>, method = body ? 'POST' : 'GET'): Promise<void> {
  try {
    const response = await fetch(apiUrl(path), requestInit({
      method,
      body: body ? JSON.stringify(body) : undefined,
    }))
    await parseEnvelope<void>(response, false)
  } catch (error) {
    if (error instanceof TypeError) throw new Error('无法连接光构服务，请检查后端地址或稍后重试')
    throw error
  }
}

export function getCurrentUser(): Promise<GouoUser> {
  return backendRequest<GouoUser>('/api/user/self')
}

export function getBackendStatus(): Promise<GouoBackendStatus> {
  return backendRequest<GouoBackendStatus>('/api/status')
}

// 后台下发的客户端设置。各处共用一次请求；切回页面时最多每分钟刷新一次，管理员修改后用户无需刷新页面
const STATUS_REFRESH_MS = 60_000
let cachedStatus: GouoBackendStatus | null = null
let statusLoadedAt = 0
let statusPending: Promise<void> | null = null
const statusListeners = new Set<(status: GouoBackendStatus) => void>()

export function refreshBackendStatus(): Promise<void> {
  if (statusPending) return statusPending
  if (Date.now() - statusLoadedAt < STATUS_REFRESH_MS) return Promise.resolve()
  statusPending = getBackendStatus()
    .then((status) => {
      cachedStatus = status
      statusLoadedAt = Date.now()
      statusListeners.forEach((listener) => listener(status))
    })
    .catch((err) => console.warn('读取后台设置失败', err))
    .finally(() => { statusPending = null })
  return statusPending
}

export function getCachedBackendStatus() {
  return cachedStatus
}

export function subscribeBackendStatus(listener: (status: GouoBackendStatus) => void) {
  statusListeners.add(listener)
  return () => { statusListeners.delete(listener) }
}

// 还没读到后台设置时不开放，避免页面刚打开或接口失败时仍把技能注入 Agent。
// 旧版后台没有这项时按开启处理；GitHub 链接导入默认只给管理员
export function isSkillsEnabled(status = cachedStatus) {
  if (!status) return false
  return status.gouo_skills_enabled !== false
}

export function isSkillImportEnabled(status = cachedStatus) {
  return status?.gouo_skill_import !== false
}

export function isSkillGithubImportOpen(status = cachedStatus) {
  return status?.gouo_skill_github_import === true
}

// 回收站保留期由后台设置；未取到后台设置时返回 null，调用方不做本地清理，避免误删服务端仍可恢复的内容
export function getLoadedTrashRetentionMs() {
  const days = cachedStatus?.gouo_trash_retention_days
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 30 ? days * 24 * 60 * 60 * 1000 : null
}

// 单个上传文件的上限由后台设置，未加载时按默认 25 MB
export function getMaxUploadBytes() {
  const bytes = cachedStatus?.gouo_max_upload_bytes
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 1024 * 1024 ? bytes : 25 * 1024 * 1024
}

// 为最多 32000 字的提示词、表单字段及 multipart 边界留出空间。旧网关默认只接收 32 MiB。
export function getImagePayloadLimit(status = cachedStatus) {
  const bytes = status?.gouo_max_request_bytes
  const max = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 2 * 1024 ** 2 ? bytes : 32 * 1024 ** 2
  return max - 256 * 1024
}

// 界面提示用的保留天数，未加载时按默认 3 天
export function getTrashRetentionDays() {
  const ms = getLoadedTrashRetentionMs()
  return ms ? ms / (24 * 60 * 60 * 1000) : 3
}

// 后台限制的一次最多生成张数；未加载或数值无效时按上限 10
export function getMaxTaskImages() {
  const n = cachedStatus?.gouo_max_images
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 10 ? n : 10
}

export function login(username: string, password: string): Promise<GouoUser> {
  return backendRequest<GouoUser>('/api/user/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
}

export function logout(): Promise<void> {
  backendToken = ''
  return backendAction('/api/user/logout')
}

export async function updateCurrentUser(displayName: string): Promise<void> {
  await backendAction('/api/user/self', { display_name: displayName.trim() }, 'PUT')
}

export function redeemCode(key: string): Promise<number> {
  return backendRequest<number>('/api/user/topup', {
    method: 'POST',
    body: JSON.stringify({ key: key.trim() }),
  })
}

export function getUsageLogs(page = 1, size = 20, filters?: { model?: string; type?: number; start?: number; end?: number }): Promise<GouoUsageLogPage> {
  const params = new URLSearchParams({ page: String(page), size: String(size), order: '-created_at' })
  if (filters?.model) params.set('model_name', filters.model)
  if (filters?.type) params.set('log_type', String(filters.type))
  if (filters?.start) params.set('start_timestamp', String(filters.start))
  if (filters?.end) params.set('end_timestamp', String(filters.end))
  return backendRequest<GouoUsageLogPage>(`/api/log/self?${params}`)
}

// 起始时间之后的消费额度合计；退款记为系统日志，不计入
export function getUsageStat(start: number): Promise<{ quota: number }> {
  return backendRequest<{ quota: number }>(`/api/log/self/stat?start_timestamp=${start}`)
}

export async function register(input: RegisterInput): Promise<void> {
  await backendAction(`/api/user/register${input.turnstileToken ? `?turnstile=${encodeURIComponent(input.turnstileToken)}` : ''}`, {
    username: input.username.trim(),
    password: input.password,
    email: input.email?.trim() || '',
    verification_code: input.verificationCode?.trim() || '',
  })
}

export function getPlaygroundToken(): Promise<string> {
  return backendRequest<string>('/api/token/playground')
}

export async function createBackendSettings(forceRefresh = false) {
  if (!backendToken || forceRefresh) backendToken = await getPlaygroundToken()
  const sameOriginBaseUrl = typeof window === 'undefined' ? '/v1' : `${window.location.origin}/v1`
  return { baseUrl: configuredBaseUrl ? `${configuredBaseUrl}/v1` : sameOriginBaseUrl, apiKey: backendToken }
}

export function isInvalidBackendTokenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /无效的令牌|令牌无效|invalid.{0,8}token|token.{0,8}(invalid|expired)|HTTP 401/i.test(message)
}

export function getCloudStorage(): Promise<GouoCloudStorage> {
  return backendRequest<GouoCloudStorage>('/api/gouo/storage')
}

export async function uploadCloudAsset(file: Blob, clientImageId: string, sha256: string): Promise<GouoCloudAsset> {
  const form = new FormData()
  form.append('file', file, `${clientImageId}.${file.type.split('/')[1] || 'png'}`)
  form.append('client_image_id', clientImageId)
  form.append('sha256', sha256)
  const response = await fetch(apiUrl('/api/gouo/assets'), { method: 'POST', credentials: 'include', headers: accountHeaders(), body: form })
  return parseEnvelope<GouoCloudAsset>(response, true)
}

export function putCloudTask(clientTaskId: string, task: Record<string, unknown>): Promise<GouoCloudTask> {
  return backendRequest<GouoCloudTask>(`/api/gouo/tasks/${encodeURIComponent(clientTaskId)}`, {
    method: 'PUT',
    body: JSON.stringify(task),
  })
}

export function listCloudTasks(hidden: boolean, cursor = ''): Promise<{ data: GouoCloudTask[]; next_cursor: string }> {
  const params = new URLSearchParams({ limit: '100' })
  if (hidden) params.set('hidden', 'true')
  if (cursor) params.set('cursor', cursor)
  return backendRequest(`/api/gouo/tasks?${params}`)
}

export function patchCloudTaskMeta(clientTaskId: string, meta: GouoCloudTaskMeta): Promise<GouoCloudTask> {
  return backendRequest<GouoCloudTask>(`/api/gouo/tasks/${encodeURIComponent(clientTaskId)}/meta`, {
    method: 'PATCH',
    body: JSON.stringify(meta),
  })
}

export function listCloudCollections(): Promise<GouoCloudCollection[]> {
  return backendRequest<GouoCloudCollection[]>('/api/gouo/collections?hidden=true')
}

export function setCloudFavorite(collectionId: string, clientTaskId: string, add: boolean): Promise<void> {
  return backendAction(`/api/gouo/collections/${encodeURIComponent(collectionId)}/tasks/${encodeURIComponent(clientTaskId)}`, undefined, add ? 'PUT' : 'DELETE')
}

export function putCloudCollection(id: string, name: string): Promise<GouoCloudCollection> {
  return backendRequest<GouoCloudCollection>(`/api/gouo/collections/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ name }),
  })
}

export function hideCloudCollection(id: string): Promise<void> {
  return backendAction(`/api/gouo/collections/${encodeURIComponent(id)}/hide`, {})
}

export async function fetchCloudAssetContent(asset: GouoCloudAsset): Promise<Blob> {
  // 素材内容按哈希寻址，允许浏览器缓存，换设备浏览作品时不会重复下载。
  const response = await fetch(apiUrl(asset.content_url), { credentials: 'include', headers: accountHeaders() })
  checkRateLimit(response)
  if (response.status === 409) await parseEnvelope<void>(response, false)
  if (!response.ok) throw new Error(`下载云端图片失败（HTTP ${response.status}）`)
  return response.blob()
}

export function setCloudTaskHidden(id: string, hidden: boolean): Promise<void> {
  return backendAction(`/api/gouo/tasks/${encodeURIComponent(id)}/${hidden ? 'hide' : 'restore'}`, {})
}

export function updatePassword(currentPassword: string, newPassword: string): Promise<void> {
  return backendAction('/api/user/password', { current_password: currentPassword, new_password: newPassword }, 'PUT')
}

export function sendEmailVerification(email: string, turnstileToken?: string): Promise<void> {
  return backendAction(`/api/verification?email=${encodeURIComponent(email)}${turnstileToken ? `&turnstile=${encodeURIComponent(turnstileToken)}` : ''}`)
}

export function bindEmail(email: string, code: string): Promise<void> {
  return backendAction(`/api/oauth/email/bind?email=${encodeURIComponent(email)}&code=${encodeURIComponent(code)}`)
}

export function sendPasswordReset(email: string, turnstileToken?: string): Promise<void> {
  return backendAction(`/api/reset_password?email=${encodeURIComponent(email)}${turnstileToken ? `&turnstile=${encodeURIComponent(turnstileToken)}` : ''}`)
}

export function resetPassword(email: string, token: string, newPassword: string): Promise<void> {
  return backendAction('/api/user/reset', { email, token, new_password: newPassword })
}

// 本地记录的云端图片已被服务端清除（如回收站过期），需要重新上传
export class GouoAssetMissingError extends Error {}

export class GouoConflictError extends Error {
  constructor(message: string, public current: unknown) { super(message) }
}
