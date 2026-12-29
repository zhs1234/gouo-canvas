import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight, Shuffle } from 'lucide-react'
import { INSPIRATION_TEMPLATES } from '../lib/inspirationTemplates'

// 用模板 ID 固定首屏顺序，灵感库增删项目时不改变已有推荐的含义。
const featured = ['product-commerce-visual', 'ink-double-exposure-poster', 'architecture-space', '3d-collectible-toy']
const categories = ['精选', '商品', '海报', '写实', '插画', '信息图']
const ordered = [
  ...featured.flatMap((name) => INSPIRATION_TEMPLATES.filter((item) => item.id === `canghe-template-${name}`)),
  ...INSPIRATION_TEMPLATES.filter((item) => !featured.includes(item.id.replace('canghe-template-', ''))),
]

export default function CreationGallery({ onApply, disabled }: { onApply: (prompt: string) => void; disabled?: boolean }) {
  const [category, setCategory] = useState('精选')
  const [start, setStart] = useState(0)
  const matches = category === '精选' ? ordered : ordered.filter((item) => item.tags.includes(category) || item.category.includes(category))
  const visible = [...matches.slice(start), ...matches.slice(0, start)].slice(0, 4)

  return <section className="creation-gallery" aria-label="灵感模板">
    <div className="gallery-heading">
      <h2>灵感模板</h2>
      <div className="gallery-filters" role="group" aria-label="模板分类">
        {categories.map((item) => <button key={item} type="button" aria-pressed={category === item}
          onClick={() => { setCategory(item); setStart(0) }}>{item}</button>)}
      </div>
      <div className="gallery-tools">
        {matches.length > 4 && <button type="button" onClick={() => setStart((start + 4) % matches.length)}><Shuffle size={14} />换一组</button>}
        <Link to="/inspiration">全部灵感<ArrowUpRight size={15} /></Link>
      </div>
    </div>
    <div className="gallery-grid" aria-live="polite">
      {visible.map((item) => <button type="button" key={item.id} disabled={disabled} onClick={() => onApply(item.prompt)}
        aria-label={`填入${item.title}模板`} className="gallery-item">
        <img src={`${import.meta.env.BASE_URL}${item.previewImage}`} alt="" loading="lazy" />
        <span className="gallery-caption"><strong>{item.title}</strong><small>{item.description}</small></span>
        <span className="gallery-apply" aria-hidden="true"><ArrowUpRight size={17} /></span>
      </button>)}
    </div>
  </section>
}
