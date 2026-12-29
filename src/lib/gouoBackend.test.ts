import { afterEach, describe, expect, it, vi } from 'vitest'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  vi.doUnmock('./storageScope')
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('gouoBackend', () => {
  it('reserves room for multipart fields and respects custom and legacy gateways', async () => {
    const { getImagePayloadLimit } = await import('./gouoBackend')
    const mib = 1024 ** 2
    expect(getImagePayloadLimit(null)).toBe(32 * mib - 256 * 1024)
    expect(getImagePayloadLimit({ gouo_max_request_bytes: 64 * mib })).toBe(64 * mib - 256 * 1024)
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, data: { gouo_max_request_bytes: 128 * mib } })))
    const { refreshBackendStatus } = await import('./gouoBackend')
    await refreshBackendStatus()
    const { assertImageInputPayloadSize } = await import('./imageApiShared')
    expect(() => assertImageInputPayloadSize([17 * mib, 17 * mib])).not.toThrow()
    expect(() => assertImageInputPayloadSize([26 * mib])).toThrow('单张')
    expect(() => assertImageInputPayloadSize(Array(8).fill(16 * mib))).toThrow('合计')
  })

  it('keeps skills disabled until backend status has loaded', async () => {
    const { isSkillsEnabled } = await import('./gouoBackend')
    expect(isSkillsEnabled()).toBe(false)
    expect(isSkillsEnabled(null)).toBe(false)
    // 旧版后台没有这项时按开启处理；明确关闭才关掉
    expect(isSkillsEnabled({})).toBe(true)
    expect(isSkillsEnabled({ gouo_skills_enabled: true })).toBe(true)
    expect(isSkillsEnabled({ gouo_skills_enabled: false })).toBe(false)
  })

  it('uses the backend default model unless the user picked a model that is still available', async () => {
    const { resolveBackendModel } = await import('./gouoBackend')
    const model = (id: string, isDefault = false) => ({ id, name: id, price_cny: 0.1, price_version: id, reference: true, mask: true, max_outputs: 1, quota: 1, ...(isDefault ? { default: true } : {}) })
    const catalog = [model('image-a'), model('image-b', true)]
    // 构建时的默认模型不在目录里：改用后台默认
    expect(resolveBackendModel(catalog, 'gpt-image-2', false)?.id).toBe('image-b')
    // 没手动选过：后台改默认模型后跟着变
    expect(resolveBackendModel(catalog, 'image-a', false)?.id).toBe('image-b')
    // 手动选过且仍可用：保留
    expect(resolveBackendModel(catalog, 'image-a', true)?.id).toBe('image-a')
    // 手动选的已下架：回到后台默认
    expect(resolveBackendModel(catalog, 'removed', true)?.id).toBe('image-b')
    // 旧后端没有 default 标记：取第一个
    expect(resolveBackendModel([model('image-a'), model('image-b')], 'gpt-image-2', false)?.id).toBe('image-a')
    expect(resolveBackendModel([], 'gpt-image-2', false)).toBeUndefined()
  })

  it('sends the loaded account on cloud requests and reloads when the session switched accounts', async () => {
    vi.doMock('./storageScope', () => ({ getLoadedStorageUserId: () => '7' }))
    const reload = vi.fn()
    vi.stubGlobal('window', { location: { reload } })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { used_bytes: 0 } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { id: 'asset' } }))
      .mockResolvedValueOnce(new Response('png', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '账号已切换', data: { code: 'account_mismatch' } }, 409))
    vi.stubGlobal('fetch', fetchMock)
    const { getCloudStorage, uploadCloudAsset, fetchCloudAssetContent, GouoConflictError } = await import('./gouoBackend')
    await getCloudStorage()
    await uploadCloudAsset(new Blob(['abc'], { type: 'image/png' }), 'image-1', 'abc')
    await fetchCloudAssetContent({ id: 'asset', sha256: '', mime_type: 'image/png', file_size: 0, content_url: '/api/gouo/assets/asset/content' })
    for (const call of fetchMock.mock.calls) expect(call[1].headers).toMatchObject({ 'X-Gouo-User': '7' })

    const error = await getCloudStorage().catch((err) => err)
    expect(error).not.toBeInstanceOf(GouoConflictError)
    expect(error.message).toBe('账号已切换')
    expect(reload).toHaveBeenCalledOnce()
  })

  it('sends Turnstile tokens on all protected account actions without changing unprotected payloads', async () => {
    const request = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ success: true })))
    vi.stubGlobal('fetch', request)
    const { register, sendEmailVerification, sendPasswordReset } = await import('./gouoBackend')
    await register({ username: 'creator', password: 'password123', turnstileToken: 'test+token&value' })
    await sendEmailVerification('a@example.invalid', 'test+token&value')
    await sendPasswordReset('a@example.invalid', 'test+token&value')
    expect(request.mock.calls.map((call) => call[0])).toEqual([
      '/api/user/register?turnstile=test%2Btoken%26value',
      '/api/verification?email=a%40example.invalid&turnstile=test%2Btoken%26value',
      '/api/reset_password?email=a%40example.invalid&turnstile=test%2Btoken%26value',
    ])
    expect(JSON.parse(request.mock.calls[0][1].body)).not.toHaveProperty('turnstileToken')
  })

  it('surfaces a rate-limited account action without promising automatic submission', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '10' } })))
    const { redeemCode, GouoRateLimitError } = await import('./gouoBackend')
    const error = await redeemCode('local-test').catch((err) => err)
    expect(error).toBeInstanceOf(GouoRateLimitError)
    expect(error.message).toBe('请求过于频繁，请稍后重试')
  })

  it('honors Retry-After even when the rate limiter returns an empty body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '180' } }))
    vi.stubGlobal('fetch', fetchMock)
    const { listCloudTasks, fetchCloudAssetContent, GouoRateLimitError } = await import('./gouoBackend')
    const start = Date.now()
    for (const request of [() => listCloudTasks(false), () => fetchCloudAssetContent({ id: 'asset', sha256: '', mime_type: 'image/png', file_size: 0, content_url: '/api/gouo/assets/asset/content' })]) {
      const error = await request().catch((err) => err)
      expect(error).toBeInstanceOf(GouoRateLimitError)
      expect(error.retryAt).toBeGreaterThanOrEqual(start + 180000)
    }
  })

  it('uses the One Hub session login endpoint with credentials', async () => {
    vi.stubEnv('VITE_GOUO_BACKEND_URL', 'https://api.gouo.example/')
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: { id: 7, username: 'creator' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { login } = await import('./gouoBackend')

    await expect(login('creator', 'password123')).resolves.toMatchObject({ id: 7 })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.gouo.example/api/user/login',
      expect.objectContaining({ method: 'POST', cache: 'no-store', credentials: 'include' }),
    )
  })

  it('accepts successful register responses that contain no data field', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, message: '' }))
    vi.stubGlobal('fetch', fetchMock)
    const { register } = await import('./gouoBackend')

    await expect(register({ username: 'creator', password: 'password123' })).resolves.toBeUndefined()
  })

  it('requests a registration verification code for the encoded email address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, message: '' }))
    vi.stubGlobal('fetch', fetchMock)
    const { sendEmailVerification } = await import('./gouoBackend')

    await expect(sendEmailVerification('creator+test@example.com')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/verification?email=creator%2Btest%40example.com',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    )
  })

  it('updates the display name and logs out through the session API', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ success: true, message: '' })))
    vi.stubGlobal('fetch', fetchMock)
    const { logout, updateCurrentUser } = await import('./gouoBackend')

    await expect(updateCurrentUser('光构创作者')).resolves.toBeUndefined()
    await expect(logout()).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/user/self',
      expect.objectContaining({ method: 'PUT', credentials: 'include' }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/user/logout',
      expect.objectContaining({ method: 'GET', cache: 'no-store', credentials: 'include' }),
    )
  })

  it('keeps recharge and usage history inside the Gouo user center', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: 5000 }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: { data: [{ created_at: 100, type: 2, quota: 120 }], page: 1, size: 10, total_count: 1 },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const { getUsageLogs, redeemCode } = await import('./gouoBackend')

    await expect(redeemCode('GOUO-CODE')).resolves.toBe(5000)
    await expect(getUsageLogs()).resolves.toMatchObject({ total_count: 1 })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/user/topup',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/log/self?page=1&size=20&order=-created_at',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('refreshes backend authentication without replacing the selected model', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: 'user-token' }))
    vi.stubGlobal('fetch', fetchMock)
    const { createBackendSettings } = await import('./gouoBackend')

    await expect(createBackendSettings()).resolves.toEqual({ baseUrl: '/v1', apiKey: 'user-token' })
    expect(await createBackendSettings()).not.toHaveProperty('model')
  })

  it('validates model capabilities, availability and the displayed quote while allowing batches of single-image requests', async () => {
    const model = { id: 'image-b', name: '图片 B', price_cny: 0.2, price_version: 'version-b', reference: false, mask: false, max_outputs: 1, quota: 100 }
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => Promise.resolve(jsonResponse({ success: true, data: url.includes('/token/') ? 'user-token' : [model] }))))
    const { getImageModelQuote, GouoPriceChangedError } = await import('./gouoBackend')
    await expect(getImageModelQuote('image-b', 0, false, 2, 'version-b')).resolves.toEqual(model)
    await expect(getImageModelQuote('image-b', 0, false, 10, 'version-b')).resolves.toEqual(model)
    await expect(getImageModelQuote('image-b', 1, false, 1, 'version-b')).rejects.toThrow('不支持当前编辑')
    await expect(getImageModelQuote('image-b', 0, true, 1, 'version-b')).rejects.toThrow('不支持当前编辑')
    for (const n of [0, -1, 11, 1.5, NaN, Infinity]) {
      await expect(getImageModelQuote('image-b', 0, false, n, 'version-b')).rejects.toThrow('图片总数量必须为 1 到 10 的整数')
    }
    await expect(getImageModelQuote('image-gone', 0, false, 1, 'version-b')).rejects.toThrow('已不可用')
    await expect(getImageModelQuote('image-b', 0, false, 1, 'old-price')).rejects.toBeInstanceOf(GouoPriceChangedError)
  })

  it.each([0, -1, 1.5])('rejects a catalog that cannot support one image per request with max_outputs %s', async (maxOutputs) => {
    const model = { id: 'image-b', name: '图片 B', price_cny: 0.2, price_version: 'version-b', reference: true, mask: true, max_outputs: maxOutputs, quota: 100 }
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => Promise.resolve(jsonResponse({ success: true, data: url.includes('/token/') ? 'user-token' : [model] }))))
    const { getImageModelQuote } = await import('./gouoBackend')
    await expect(getImageModelQuote('image-b', 0, false, 2, 'version-b')).rejects.toThrow('图片模型目录格式无效')
  })

  it('refreshes an expired catalog token once without selecting a different model', async () => {
    const model = { id: 'image-b', name: '图片 B', price_cny: 0.2, price_version: 'version-b', reference: false, mask: false, max_outputs: 2, quota: 100 }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: 'old-token' }))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '图片令牌无效，请重新登录' }, 401))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: 'new-token' }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: [model] }))
    vi.stubGlobal('fetch', fetchMock)
    const { getImageModels } = await import('./gouoBackend')
    await expect(getImageModels()).resolves.toEqual([model])
    expect(fetchMock.mock.calls[3][1].headers).toMatchObject({ 'X-Gouo-Token': 'new-token' })
  })

  it('surfaces backend business errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      success: false,
      message: '额度不足',
    })))
    const { getPlaygroundToken } = await import('./gouoBackend')

    await expect(getPlaygroundToken()).rejects.toThrow('额度不足')
  })

  it('recognizes backend token failures without treating unrelated errors as authentication failures', async () => {
    const { isInvalidBackendTokenError } = await import('./gouoBackend')

    expect(isInvalidBackendTokenError(new Error('无效的令牌'))).toBe(true)
    expect(isInvalidBackendTokenError(new Error('HTTP 401'))).toBe(true)
    expect(isInvalidBackendTokenError(new Error('Provider API error: token expired'))).toBe(true)
    expect(isInvalidBackendTokenError(new Error('额度不足'))).toBe(false)
  })

  it('uploads cloud assets with the authenticated session and client image id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: { id: 'asset-1', sha256: 'abc', mime_type: 'image/png', file_size: 3, content_url: '/api/gouo/assets/asset-1/content' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { uploadCloudAsset } = await import('./gouoBackend')

    await expect(uploadCloudAsset(new Blob(['abc'], { type: 'image/png' }), 'image-1', 'abc')).resolves.toMatchObject({ id: 'asset-1' })
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(fetchMock.mock.calls[0][0]).toBe('/api/gouo/assets')
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' })
    expect((init.body as FormData).get('client_image_id')).toBe('image-1')
  })

  it('checks image params against the limits the backend sets for the model', async () => {
    const { getImageParamIssue } = await import('./gouoBackend')
    const base = { id: 'image-a', name: 'A', price_cny: 0.1, price_version: 'v', reference: true, mask: false, max_outputs: 1, quota: 1 }
    const params = { size: '1024x1024', quality: 'medium' as const, moderation: 'auto' as const }
    // 开放全部档位、画质和张数不限时都放行；没有开放档位时只能用自动尺寸
    const open = { ...base, sizes: ['1K', '2K', '4K'] as const }
    expect(getImageParamIssue({ ...open, sizes: [...open.sizes] }, { ...params, size: '3840x2160', quality: 'high' }, 16)).toBe('')
    expect(getImageParamIssue(base, params, 0)).toContain('不支持该分辨率')
    expect(getImageParamIssue(base, { ...params, size: 'auto' }, 0)).toBe('')
    const limited = { ...base, sizes: ['1K' as const], qualities: ['low', 'medium'], max_inputs: 2 }
    expect(getImageParamIssue(limited, params, 2)).toBe('')
    expect(getImageParamIssue(limited, { ...params, size: 'auto' }, 0)).toBe('')
    expect(getImageParamIssue(limited, { ...params, size: '2048x2048' }, 0)).toContain('不支持该分辨率')
    // 只开放 2K 时，1K 档位的尺寸也不放行
    expect(getImageParamIssue({ ...base, sizes: ['2K' as const] }, params, 0)).toContain('不支持该分辨率')
    expect(getImageParamIssue({ ...base, sizes: ['2K' as const] }, { ...params, size: '2048x2048' }, 0)).toBe('')
    expect(getImageParamIssue(limited, { ...params, quality: 'high' }, 0)).toContain('不开放所选画质')
    // 自动画质可能被上游选成高画质，只开放部分画质时不放行
    expect(getImageParamIssue(limited, { ...params, quality: 'auto' }, 0)).toContain('不开放自动画质')
    expect(getImageParamIssue(limited, params, 3)).toContain('最多使用 2 张参考图')
    // 后台未开放宽松审核
    expect(getImageParamIssue(base, { ...params, size: 'auto', moderation: 'low' }, 0)).toBe('运营方未开放宽松审核')
  })

  it('only opens xhigh and max qualities when the backend lists them explicitly', async () => {
    const { getImageParamIssue, getModelQualityOptions } = await import('./gouoBackend')
    const base = { id: 'image-a', name: 'A', price_cny: 0.1, price_version: 'v', reference: true, mask: false, max_outputs: 1, quota: 1 }
    const params = { size: 'auto', moderation: 'auto' as const }
    // 不限画质时只等价于 low/medium/high
    expect(getModelQualityOptions(base)).toEqual(['auto', 'low', 'medium', 'high'])
    expect(getModelQualityOptions()).toEqual(['auto', 'low', 'medium', 'high'])
    expect(getImageParamIssue(base, { ...params, quality: 'xhigh' }, 0)).toContain('不开放所选画质')
    expect(getImageParamIssue(base, { ...params, quality: 'max' }, 0)).toContain('不开放所选画质')
    const premium = { ...base, qualities: ['max', 'low', 'high', 'xhigh', 'medium'] }
    expect(getModelQualityOptions(premium)).toEqual(['auto', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(getImageParamIssue(premium, { ...params, quality: 'xhigh' }, 0)).toBe('')
    expect(getImageParamIssue(premium, { ...params, quality: 'max' }, 0)).toBe('')
    // 自动画质仍只在开放高画质时可用
    const noHigh = { ...base, qualities: ['medium', 'xhigh'] }
    expect(getModelQualityOptions(noHigh)).toEqual(['medium', 'xhigh'])
    expect(getImageParamIssue(noHigh, { ...params, quality: 'auto' }, 0)).toContain('不开放自动画质')
  })

  it('prices a request by size tier and quality ratios', async () => {
    const { getImagePrice } = await import('./gouoBackend')
    const base = { id: 'image-a', name: 'A', price_cny: 0.2, price_version: 'v', reference: true, mask: false, max_outputs: 1, quota: 1 }
    // 旧服务端没有系数：按基础单价乘张数
    expect(getImagePrice(base, {})).toBe(0.2)
    expect(getImagePrice(base, { size: '3840x2160', quality: 'low', n: 3 })).toBeCloseTo(0.6)
    const model = { ...base, tier_ratios: { '1K': 0.5, '4K': 4 }, quality_ratios: { low: 0.25, high: 2, max: 10 } }
    // 自动尺寸按 1K、自动画质按高画质
    expect(getImagePrice(model, { size: 'auto', quality: 'auto' })).toBeCloseTo(0.2)
    expect(getImagePrice(model, {})).toBeCloseTo(0.2)
    expect(getImagePrice(model, { size: '1024x1024', quality: 'low', n: 2 })).toBeCloseTo(0.05)
    // 缺省的键按 1
    expect(getImagePrice(model, { size: '2048x2048', quality: 'medium' })).toBeCloseTo(0.2)
    expect(getImagePrice(model, { size: '3840x2160', quality: 'max', n: 2 })).toBeCloseTo(16)
  })

  it('accepts price ratios and native transparency in the catalog while staying compatible with old responses', async () => {
    const base = { id: 'image-b', name: '图片 B', price_cny: 0.2, price_version: 'version-b', reference: false, mask: false, max_outputs: 1, quota: 100 }
    const load = async (models: unknown[]) => {
      vi.resetModules()
      vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => Promise.resolve(jsonResponse({ success: true, data: url.includes('/token/') ? 'user-token' : models }))))
      const { getImageModels } = await import('./gouoBackend')
      return getImageModels()
    }
    const full = { ...base, qualities: ['low', 'high', 'xhigh', 'max'], tier_ratios: { '1K': 1, '4K': 3.5 }, quality_ratios: { xhigh: 4, max: 8 }, transparent: true }
    await expect(load([base, full])).resolves.toEqual([base, full])
    await expect(load([{ ...base, tier_ratios: null, quality_ratios: null, transparent: null }])).resolves.toHaveLength(1)
    for (const invalid of [{ tier_ratios: { '2K': 0 } }, { tier_ratios: [2] }, { quality_ratios: { max: '8' } }, { quality_ratios: { high: -1 } }, { tier_ratios: 2 }, { transparent: 'yes' }]) {
      await expect(load([{ ...base, ...invalid }])).rejects.toThrow('图片模型目录格式无效')
    }
  })
})
