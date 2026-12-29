import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { ensureImageCached, executeTask, useStore } from '../../store'
import { useAgentStore } from '../../stores/agentStore'
import { useCanvasStore } from '../../stores/canvasStore'
import { fileToDataUrl } from '../../lib/dataUrl'
import { storeImageWithSize } from '../../lib/db'
import { getMaxTaskImages, getMaxUploadBytes } from '../../lib/gouoBackend'
import { AGENT_CONTINUE_PROMPT, executeAgentTool } from '../../lib/agent/tools'
import { downloadImageIds, formatExportFileTime } from '../../lib/downloadImages'
import { MAX_ACTIVE_SKILLS } from '../../lib/skills/catalog'
import { useAgentSkills } from '../../hooks/useAgentSkills'
import type { AgentConversation, AgentToolCall } from '../../lib/agent/types'
import CreationGallery from '../CreationGallery'
import BackendModelSelector from '../BackendModelSelector'
import ModelSelect from '../ModelSelect'
import { ChevronDownIcon, CloseIcon, CopyIcon, DownloadIcon, PlusIcon, RefreshIcon, SettingsIcon, SparklesIcon } from '../icons'
import './agent.css'

const toolLabels: Record<string, string> = {
  get_canvas: '查看画布',
  apply_canvas_operations: '编辑画布',
  create_image_task: '生成图片',
  get_task_status: '查询生成进度',
  add_task_output: '放入画布',
  select_reference: '选择参考图',
  activate_skill: '启用技能',
  read_skill_file: '读取技能资料',
  read_site_guide: '查看使用说明',
}

// gallery 为点开大图时可左右切换的图片；只在会话消息里传，输入框附件和参考图选择器里不可点开
function AgentImage({ id, onRemove, gallery }: { id: string; onRemove?: () => void; gallery?: string[] }) {
  const [url, setUrl] = useState<string>()
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    let disposed = false
    setUrl(undefined)
    setUnavailable(false)
    void ensureImageCached(id).then((value) => {
      if (!disposed) { setUrl(value); setUnavailable(!value) }
    }).catch((error) => {
      console.warn('Agent 附件加载失败', error)
      if (!disposed) setUnavailable(true)
    })
    return () => { disposed = true }
  }, [id])
  const img = url ? <img src={url} alt="创作参考图" loading="lazy" /> : <span>{unavailable ? '图片暂不可用' : '图片加载中'}</span>
  if (gallery && url) return <span className="agent-reference is-interactive" data-image-id={id}>
    <button type="button" className="agent-reference-open" aria-label="查看大图" onClick={() => useStore.getState().setLightboxImageId(id, gallery)}>{img}</button>
    <button type="button" className="agent-reference-download" aria-label="下载图片" title="下载图片" onClick={() => {
      void downloadImageIds([id], `agent-${formatExportFileTime(new Date())}`).then((result) => {
        if (result.failCount) useStore.getState().showToast('图片下载失败', 'error')
      })
    }}><DownloadIcon width={14} height={14} /></button>
  </span>
  return <span className="agent-reference" data-image-id={id}>
    {img}
    {onRemove && <button type="button" onClick={onRemove} aria-label="移除参考图"><CloseIcon width={12} height={12} /></button>}
  </span>
}

export function ToolCall({ call, conversationId, running }: { call: AgentToolCall; conversationId: string; running?: boolean }) {
  const notStarted = call.execution === 'not_started' && call.status === 'error'
  return <div><details className={`agent-tool agent-tool-${call.status}`}>
    <summary><span className="agent-status-dot" /><span>{toolLabels[call.name] || call.name}</span><span>{notStarted ? '未执行' : call.recovery === 'unconfirmed' ? '结果待核对' : call.recovery === 'acknowledged' ? '已核对原请求' : call.recovery === 'matched' ? '已找回原任务' : call.status === 'running' ? '执行中' : call.status === 'done' ? call.name === 'create_image_task' ? '已提交' : '已完成' : call.status === 'error' ? '未完成' : '准备中'}</span></summary>
    <div className="agent-tool-detail">
      {notStarted && <p>{call.name === 'create_image_task' ? '图片请求尚未提交，可继续对话完成。' : '工具尚未执行，可继续对话完成。'}</p>}
      <p>调用参数</p><pre>{call.arguments}</pre>
      {call.result && <><p>执行结果</p><pre>{call.result}</pre></>}
    </div>
  </details>{!notStarted && call.recovery === 'unconfirmed' && <div className="agent-resume"><span>原请求可能已提交，请核对我的作品和使用记录。</span><button type="button" className="agent-text-button" disabled={running} onClick={() => useStore.getState().setConfirmDialog({
    title: '确认已核对原图片请求',
    message: '原请求可能已经扣费。请先核对我的作品和用户中心的使用记录。确认后仅允许后续新的生成请求，原记录仍保留；不会恢复原任务，也不会自动重新生成。',
    confirmText: '已核对，允许新请求',
    action: () => useAgentStore.getState().acknowledgeImageRecovery(conversationId, call.id),
  })}>已核对，允许新的生成请求</button></div>}</div>
}

function AgentTask({ taskId, conversation }: { taskId: string; conversation: AgentConversation }) {
  const task = useStore((state) => state.tasks.find((item) => item.id === taskId))
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState('')
  const [added, setAdded] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [now, setNow] = useState(Date.now)
  const running = task?.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  if (!task) return <div className="agent-task">图片任务记录已移除，附件仍保留在会话中。</div>
  // 生成中按目标尺寸占位，auto 尺寸按方图
  const sizeMatch = task.params.size.match(/^(\d+)x(\d+)$/)
  const ratio = sizeMatch ? Number(sizeMatch[1]) / Number(sizeMatch[2]) : 1
  const pendingCount = running ? Math.max(1, task.params.n - task.outputImages.length - (task.outputErrors?.length ?? 0)) : 0
  const elapsed = Math.max(0, Math.floor((now - task.createdAt) / 1000))
  // 阶段按用时推算，不代表上游真实进度
  const stage = elapsed < 6 ? ['读懂你的想法', '提炼主体、风格与氛围']
    : elapsed < 18 ? ['铺陈构图', '安排画面布局与视角']
      : elapsed < 40 ? ['落笔上色', '一层层画出形体与色彩']
        : elapsed < 80 ? ['打磨光影细节', '调整质感、光线与边缘']
          : ['最后润色', '马上就好，请稍候']
  const elapsedText = elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分 ${String(elapsed % 60).padStart(2, '0')} 秒`
  const addToCanvas = async () => {
    setAdding(true)
    setAddError('')
    try {
      await executeAgentTool({ conversation, name: 'add_task_output', arguments: JSON.stringify({ taskId }), callId: crypto.randomUUID(), signal: new AbortController().signal })
      setAdded(true)
      useStore.getState().showToast('图片已放入画布', 'success')
    } catch (error) {
      const message = error instanceof Error ? error.message : '加入画布失败'
      setAddError(message)
      useStore.getState().showToast(message, 'error')
    } finally { setAdding(false) }
  }
  return <div className="agent-task">
    <div className="agent-task-heading"><span className={`agent-status-dot ${task.status === 'running' ? 'is-running' : ''}`} />{recovering ? '正在取回原请求结果，不会重新生成' : task.status === 'running' ? '图片正在生成，切换页面后仍会继续' : task.outputErrors?.length ? `成功 ${task.outputImages.length} 张，失败 ${task.outputErrors.length} 张（共 ${Math.max(task.params.n, task.outputImages.length + task.outputErrors.length)} 张）` : task.status === 'error' ? '图片生成未完成' : `已生成 ${task.outputImages.length} 张图片`}</div>
    {task.error && <p className="agent-error">{task.error}</p>}
    {task.outputErrors?.map((entry) => <p className="agent-error" key={entry.requestIndex}>第 {entry.requestIndex + 1} 张：{entry.error}</p>)}
    {(task.outputImages.length > 0 || pendingCount > 0) && <div className="agent-result-images">
      {task.outputImages.map((id) => <AgentImage key={id} id={id} gallery={task.outputImages} />)}
      {Array.from({ length: pendingCount }, (_, idx) => <div key={idx} className="agent-image-pending" style={{ '--ratio': ratio } as CSSProperties} role="status">
        <div key={stage[0]} className="agent-image-pending-text">
          <strong>{stage[0]}</strong>
          <span>{stage[1]}</span>
        </div>
        <span className="agent-image-pending-meta">{sizeMatch ? `${sizeMatch[1]} × ${sizeMatch[2]} · ` : ''}{elapsedText}</span>
      </div>)}
    </div>}
    {(task.status === 'error' || Boolean(task.outputErrors?.length)) && <button type="button" className="agent-text-button" onClick={() => useStore.getState().setDetailTaskId(taskId)}>查看结果与失败原因</button>}
    {task.gouoPriceVersion && task.status === 'error' && !task.outputImages.length && <button type="button" className="agent-text-button" disabled={recovering} title="只取回原请求的图片，不会重新生成或扣费" onClick={() => {
      setRecovering(true)
      void executeTask(taskId, true).catch((error) => useStore.getState().showToast(error instanceof Error ? error.message : '取回结果失败', 'error')).finally(() => setRecovering(false))
    }}>取回原结果（不重新扣费）</button>}
    {task.status === 'done' && conversation.projectId && <button type="button" className="agent-text-button" disabled={adding} onClick={() => void addToCanvas()}>{adding ? '正在加入…' : added ? '已加入关联画布' : '加入关联画布'}</button>}
    {addError && <p role="alert" className="agent-error">{addError}</p>}
  </div>
}

export default function AgentWorkspace({ conversationId, onOpenConversation, onConversationReady, projectId, embedded = false, showGallery = false }: {
  conversationId?: string
  onOpenConversation: (id: string) => void
  onConversationReady?: (id: string) => void
  projectId?: string
  embedded?: boolean
  showGallery?: boolean
}) {
  const conversations = useAgentStore((state) => state.conversations)
  const models = useAgentStore((state) => state.models)
  const modelError = useAgentStore((state) => state.modelError)
  const modelsLoading = useAgentStore((state) => state.modelsLoading)
  const projects = useCanvasStore((state) => state.projects)
  const tasks = useStore((state) => state.tasks)
  const [localId, setLocalId] = useState('')
  const [loadError, setLoadError] = useState('')
  const [uploading, setUploading] = useState(false)
  // 输入框下方同一时间只展开一个面板：引用图片、技能或设置
  const [panel, setPanel] = useState<'' | 'references' | 'skills' | 'settings'>('')
  const showReferences = panel === 'references'
  const showSkills = panel === 'skills'
  const skills = useAgentSkills()
  const creating = useRef<Promise<AgentConversation> | null>(null)
  const creatingForProject = useRef(projectId)
  const fileInput = useRef<HTMLInputElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const timeline = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)
  const id = conversationId || localId
  const conversation = conversations.find((item) => item.id === id && !item.hiddenAt)
  const running = conversation?.status === 'running'
  const started = Boolean(conversation?.messages.length)
  const model = models.find((item) => item.id === conversation?.modelId)
  const unavailableModel = Boolean(conversation?.modelId && !modelsLoading && !model)
  const history = conversations.filter((item) => !item.hiddenAt && item.messages.length).sort((left, right) => right.updatedAt - left.updatedAt)
  const linkedProject = projects.find((project) => project.id === conversation?.projectId && !project.hiddenAt)
  // 原对话模型或关联画布已不可用时默认展开设置，用户能直接看到并重新选择
  const showSettings = panel === 'settings' || (panel === '' && (unavailableModel || Boolean(conversation?.projectId && !linkedProject)))
  const referenceOptions = [...new Set([
    ...(linkedProject?.nodes.flatMap((node) => [node.metadata?.imageId, node.metadata?.storageKey, ...(node.metadata?.images?.map((image) => image.storageKey) || [])]).filter((imageId): imageId is string => !!imageId) || []),
    ...tasks.filter((task) => !task.cloudHiddenAt && task.outputImages.length).slice(0, 24).flatMap((task) => task.outputImages),
  ])].slice(0, 36)

  useEffect(() => {
    let disposed = false
    const initialize = async () => {
      await Promise.all([useAgentStore.getState().hydrate(), useCanvasStore.getState().hydrate(), useAgentStore.getState().loadModels()])
      if (disposed) return
      if (conversationId) {
        if (!useAgentStore.getState().conversations.some((item) => item.id === conversationId && !item.hiddenAt)) setLoadError('此会话不存在或已归档，请打开历史对话或创建新对话')
        else setLoadError('')
        return
      }
      if (creatingForProject.current !== projectId) {
        creatingForProject.current = projectId
        creating.current = null
      }
      if (!creating.current) {
        const existing = projectId && useAgentStore.getState().conversations.filter((item) => item.projectId === projectId && !item.hiddenAt).sort((left, right) => right.updatedAt - left.updatedAt)[0]
        creating.current = existing ? Promise.resolve(existing) : useAgentStore.getState().createConversation(projectId)
      }
      const created = await creating.current
      if (!disposed) {
        setLocalId(created.id)
        onConversationReady?.(created.id)
      }
    }
    void initialize().catch((error) => { if (!disposed) setLoadError(error instanceof Error ? error.message : '无法加载会话') })
    return () => { disposed = true }
  }, [conversationId, projectId, onConversationReady])

  useEffect(() => {
    const fallback = models.find((model) => model.default) || models[0]
    if (conversation && !conversation.modelId && fallback) useAgentStore.getState().configureConversation(conversation.id, { modelId: fallback.id })
  }, [conversation, models])

  useEffect(() => {
    const node = textarea.current
    if (!node) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(220, Math.max(64, node.scrollHeight))}px`
  }, [conversation?.draft])

  useEffect(() => {
    if (followBottom.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight
  }, [conversation?.messages])

  const newConversation = async () => {
    try {
      const created = await useAgentStore.getState().createConversation(projectId)
      creating.current = Promise.resolve(created)
      setLocalId(created.id)
      onOpenConversation(created.id)
    } catch (error) { setLoadError(error instanceof Error ? error.message : '创建会话失败') }
  }

  const send = async (text?: string) => {
    if (!conversation) return
    try {
      onOpenConversation(conversation.id)
      followBottom.current = true
      await useAgentStore.getState().send(conversation.id, text)
    } catch (error) { useStore.getState().showToast(error instanceof Error ? error.message : '发送失败', 'error') }
  }

  const attachFiles = async (files: File[]) => {
    if (!conversation || running || uploading) return
    if (files.length + conversation.referenceImageIds.length > 16) { useStore.getState().showToast('最多添加 16 张参考图', 'error'); return }
    if (files.some((file) => !/^image\/(png|jpeg|webp|gif)$/.test(file.type) || file.size > getMaxUploadBytes())) { useStore.getState().showToast(`请上传 PNG、JPEG、WebP 或 GIF 图片，单张不超过 ${Math.round(getMaxUploadBytes() / 1024 / 1024)} MB`, 'error'); return }
    setUploading(true)
    try {
      const images = await Promise.all(files.map(async (file) => storeImageWithSize(await fileToDataUrl(file))))
      const current = useAgentStore.getState().conversations.find((item) => item.id === conversation.id)!
      useAgentStore.getState().configureConversation(conversation.id, { referenceImageIds: [...new Set([...current.referenceImageIds, ...images.map((image) => image.id)])] })
    } catch (error) { useStore.getState().showToast(error instanceof Error ? error.message : '上传参考图失败', 'error') }
    finally { setUploading(false) }
  }

  const activeSkills = skills.filter((skill) => conversation?.skills?.includes(skill.key))
  const toggleSkill = (key: string) => {
    if (!conversation) return
    const active = activeSkills.map((skill) => skill.key)
    if (!active.includes(key) && active.length >= MAX_ACTIVE_SKILLS) { useStore.getState().showToast(`最多同时启用 ${MAX_ACTIVE_SKILLS} 个技能`, 'error'); return }
    useAgentStore.getState().configureConversation(conversation.id, { skills: active.includes(key) ? active.filter((value) => value !== key) : [...active, key] })
  }

  const applyIdea = (text: string) => {
    if (!conversation || running) return
    const fill = (value: string) => {
      if (value.length > 20_000) {
        useStore.getState().showToast('追加后超过 20000 字，请先精简草稿', 'error')
        return
      }
      useAgentStore.getState().updateDraft(id, value)
      textarea.current?.focus()
    }
    const draft = conversation.draft
    if (!draft.trim() || draft === text) return fill(text)
    useStore.getState().setConfirmDialog({
      title: '保留当前草稿吗？',
      message: '可以把新内容接在草稿后面，也可以替换原文。参考图和设置会保留。',
      buttons: [
        { label: '取消', tone: 'secondary', action: () => {} },
        { label: '追加', tone: 'secondary', action: () => fill(draft + '\n\n' + text) },
        { label: '替换', action: () => fill(text) },
      ],
    })
  }

  const composer = <div className="agent-composer-region">
    {activeSkills.length ? <div className="agent-skill-chips">{activeSkills.map((skill) => <span key={skill.key} className="agent-skill-chip" title={skill.description}>{skill.title}{!running && <button type="button" aria-label={`停用技能 ${skill.title}`} onClick={() => toggleSkill(skill.key)}><CloseIcon width={11} height={11} /></button>}</span>)}</div> : null}
    {conversation?.referenceImageIds.length ? <div className="agent-attachments">{conversation.referenceImageIds.map((imageId) => <AgentImage key={imageId} id={imageId} onRemove={running ? undefined : () => useAgentStore.getState().configureConversation(id, { referenceImageIds: conversation.referenceImageIds.filter((value) => value !== imageId) })} />)}</div> : null}
    <form className="agent-composer" onSubmit={(event) => { event.preventDefault(); void send() }}
      onDragOver={(event) => { if ([...event.dataTransfer.types].includes('Files')) event.preventDefault() }}
      onDrop={(event) => { event.preventDefault(); void attachFiles([...event.dataTransfer.files]) }}>
      <div className="agent-composer-input">
        <button className="agent-upload-tile" type="button" aria-label="添加参考图片" disabled={running || uploading || !conversation} onClick={() => fileInput.current?.click()}><PlusIcon width={20} height={20} /></button>
        <textarea ref={textarea} aria-label="向 Agent 发送创作需求" placeholder="说说你想做什么，例如「给这款耳机设计一组电商主图」" value={conversation?.draft || ''} maxLength={20_000} disabled={!conversation}
          onChange={(event) => useAgentStore.getState().updateDraft(id, event.target.value)}
          onPaste={(event) => { const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); void attachFiles(files) } }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!running && !uploading) void send() } }} />
      </div>
      <div className="agent-composer-footer">
        <span className="agent-mode"><SparklesIcon width={16} height={16} /> Agent</span>
        <button type="button" className={`composer-chip${showReferences ? ' is-active' : ''}`} aria-label="选择已有图片作为参考" aria-expanded={showReferences} disabled={running || !conversation} onClick={() => setPanel(showReferences ? '' : 'references')}>@ 引用图片</button>
        {skills.length > 0 && <button type="button" className={`composer-chip${showSkills ? ' is-active' : ''}`} aria-label="选择技能" aria-expanded={showSkills} disabled={running || !conversation} onClick={() => setPanel(showSkills ? '' : 'skills')}>技能{activeSkills.length ? ` ${activeSkills.length}` : ''}</button>}
        <button type="button" className={`composer-chip${showSettings ? ' is-active' : ''}`} aria-label="模型、张数与画布设置" aria-expanded={showSettings} disabled={!conversation} onClick={() => setPanel(showSettings ? '' : 'settings')}><SettingsIcon width={15} height={15} />设置</button>
        <span className="agent-composer-spacer" />
        {running ? <button type="button" className="agent-send agent-stop" aria-label="停止 Agent" title="停止对话；已提交的图片继续生成" onClick={() => useAgentStore.getState().stop(id)}><span /></button> : <button className="agent-send" type="submit" aria-label="发送" disabled={!conversation?.draft.trim() || uploading || !model || modelsLoading}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M12 19V5m-6 6 6-6 6 6" /></svg></button>}
      </div>
      {showSettings && <div className="agent-settings-panel">
        <label title={model ? model.vision ? '可理解上传的参考图片' : '附件可用于图片生成，此对话模型不直接识图' : undefined}><span>对话模型</span><ModelSelect compact label="Agent 模型" models={models} value={conversation?.modelId || ''} disabled={running || modelsLoading || !conversation} placeholder={modelsLoading ? '正在加载…' : unavailableModel ? '原模型已不可用，请重新选择' : !models.length ? '暂无可用模型' : undefined} onChange={(modelId) => useAgentStore.getState().configureConversation(id, { modelId })} /></label>
        <div><span>图片模型</span><BackendModelSelector compact onReady={() => {}} /></div>
        <label title="Agent 生成图片时默认每次的张数；在消息里写明张数时以消息为准"><span>每次张数</span><span className="composer-chip"><select aria-label="每次生成张数" value={Math.min(conversation?.imageCount ?? 1, getMaxTaskImages())} disabled={running || !conversation} onChange={(event) => useAgentStore.getState().configureConversation(id, { imageCount: Number(event.target.value) })}>{Array.from({ length: getMaxTaskImages() }, (_, idx) => <option key={idx} value={idx + 1}>{idx + 1} 张</option>)}</select><ChevronDownIcon aria-hidden="true" width={14} height={14} /></span></label>
        <label className="agent-canvas-select"><span>关联画布</span><span className="composer-chip"><select aria-label="关联画布" value={conversation?.projectId || ''} disabled={running || !conversation} onChange={(event) => useAgentStore.getState().configureConversation(id, { projectId: event.target.value || undefined })}><option value="">未关联</option>{conversation?.projectId && !linkedProject && <option value={conversation.projectId} disabled>原画布已不可用</option>}{projects.filter((project) => !project.hiddenAt).map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}</select><ChevronDownIcon aria-hidden="true" width={14} height={14} /></span></label>
      </div>}
      <input hidden type="file" ref={fileInput} multiple accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => { void attachFiles([...event.target.files || []]); event.target.value = '' }} />
      {showSkills && <div className="agent-skill-picker"><p>启用的技能会让 Agent 按其中的方法构思和撰写提示词；也可以在消息里输入 $名称 启用。最多同时启用 {MAX_ACTIVE_SKILLS} 个。<button type="button" onClick={() => useStore.getState().setShowSettings(true, 'skills')}>管理和导入技能</button></p><div>{skills.map((skill) => <button type="button" key={skill.key} aria-pressed={activeSkills.includes(skill)} onClick={() => toggleSkill(skill.key)}><strong>{skill.title}<code>${skill.name}</code></strong><span>{skill.description}</span></button>)}</div></div>}
      {showReferences && <div className="agent-reference-picker"><p>画布素材与最近生成的图片</p><div>{referenceOptions.map((imageId) => <button type="button" key={imageId} aria-label={`引用图片 ${imageId.slice(0, 8)}`} aria-pressed={conversation?.referenceImageIds.includes(imageId)} onClick={() => {
        if (!conversation) return
        const refs = conversation.referenceImageIds
        if (!refs.includes(imageId) && refs.length >= 16) { useStore.getState().showToast('最多添加 16 张参考图', 'error'); return }
        useAgentStore.getState().configureConversation(id, { referenceImageIds: refs.includes(imageId) ? refs.filter((value) => value !== imageId) : [...refs, imageId] })
      }}><AgentImage id={imageId} /></button>)}{!referenceOptions.length && <span>暂无可引用的图片，可点 + 上传参考图。</span>}</div></div>}
    </form>
    {(modelError || loadError) && <div role="alert" className="agent-inline-error">{modelError || loadError}<button type="button" onClick={() => void useAgentStore.getState().loadModels()}>刷新模型</button></div>}
    {unavailableModel && !modelError && <div role="alert" className="agent-inline-error">原 Agent 模型已不可用，请在「设置」里重新选择后发送。</div>}
    {uploading && <p role="status" className="agent-composer-note">正在添加参考图…</p>}
    {!modelError && !loadError && <p className="agent-composer-note">Enter 发送，Shift + Enter 换行</p>}
  </div>

  return <section className={`agent-workspace ${started ? 'agent-started' : 'agent-empty'} ${embedded ? 'agent-embedded' : ''}`} aria-label="Agent 创作助手">
    <header className="agent-page-header">
      <h1>{started ? conversation?.title : '创作助手'}</h1>
      <div className="agent-page-actions"><details className="agent-history"><summary>历史对话</summary><div>{history.length ? history.map((item) => <button type="button" key={item.id} onClick={(event) => { onOpenConversation(item.id); event.currentTarget.closest('details')?.removeAttribute('open') }}>{item.title}<small>{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</small></button>) : <p>你的对话会显示在这里</p>}</div></details><button type="button" className="agent-text-button" onClick={() => void newConversation()}><PlusIcon width={16} height={16} />新对话</button></div>
    </header>
    {started ? <>
      <div ref={timeline} className="agent-timeline" onScroll={() => { const el = timeline.current; if (el) followBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }}>
        <div className="agent-message-list" role="log" aria-label="会话消息">
          {conversation?.messages.map((message) => {
            if (message.role === 'tool') {
              const taskImages = new Set(tasks.filter((task) => message.taskIds?.includes(task.id)).flatMap((task) => task.outputImages))
              const attachments = (message.referenceImageIds || []).filter((imageId) => !taskImages.has(imageId))
              return <div className="agent-tool-results" key={message.id}>{message.taskIds?.map((taskId) => <AgentTask key={taskId} taskId={taskId} conversation={conversation} />)}{attachments.length && message.toolName !== 'select_reference' ? <div className="agent-attachments">{attachments.map((imageId) => <AgentImage key={imageId} id={imageId} gallery={attachments} />)}</div> : null}</div>
            }
            return <article className={`agent-message agent-message-${message.role}`} key={message.id}>
              {message.role === 'assistant' && <div className="agent-message-state">{running && message === conversation.messages[conversation.messages.length - 1] ? <><span className="agent-status-dot is-running" />正在创作</> : '光构 Agent'}</div>}
              {message.referenceImageIds?.length ? <div className="agent-attachments">{message.referenceImageIds.map((imageId, _, list) => <AgentImage key={imageId} id={imageId} gallery={list} />)}</div> : null}
              {message.content && <div className="agent-message-content">{message.content}</div>}
              {message.toolCalls?.map((call) => <ToolCall key={call.id || call.name} call={call} conversationId={conversation.id} running={running} />)}
              {message.role === 'assistant' && message.content && <div className="agent-message-actions"><button type="button" title="复制回复" aria-label="复制回复" onClick={() => { void navigator.clipboard.writeText(message.content).then(() => useStore.getState().showToast('已复制回复', 'success')).catch(() => useStore.getState().showToast('复制失败，请手动选择文字', 'error')) }}><CopyIcon width={15} height={15} /></button><span>内容由 AI 生成</span></div>}
            </article>
          })}
          {conversation?.error && <div role="alert" className="agent-run-error">{conversation.error}</div>}
          {!running && ['stopped', 'interrupted', 'error'].includes(conversation?.status || '') && <div className="agent-resume"><span>{conversation?.status === 'stopped' ? '已停止；已提交的图片任务继续生成。' : '内容已保留。'}已提交的任务请勿重复提交，尚未提交的步骤可继续完成。</span><button type="button" className="agent-text-button" disabled={!model} onClick={() => void send(AGENT_CONTINUE_PROMPT)}><RefreshIcon width={15} height={15} />继续对话</button></div>}
        </div>
      </div>
      <div className="agent-bottom-composer">{composer}</div>
    </> : <div className="agent-empty-content">
      <div className="agent-hero"><span>光构创作助手</span><h2>今天想创作什么？</h2></div>
      {composer}
      <div className="agent-suggestions">
        {[
          ['商品主图', '我想为一款商品设计主图。请先了解商品、卖点和发布平台，再给出三种构图建议。'],
          ['更换背景', '我想保留参考图里的商品外观和角度，只更换背景。请先帮我确定场景和光线。'],
          ['系列海报', '帮我策划一组主视觉统一的系列海报，先确认主题、受众和画面比例。'],
          linkedProject ? ['整理画布', '请根据当前画布内容提出分组和布局建议。'] : ['构思分镜', '我想把一个故事画成分镜，请先问我故事梗概，再设计连续的画面。'],
        ].map(([label, prompt]) => <button type="button" key={label} disabled={!conversation || running} onClick={() => applyIdea(prompt)}>{label}</button>)}
      </div>
      {showGallery && !embedded && <CreationGallery onApply={applyIdea} disabled={!conversation || running} />}
    </div>}
  </section>
}
