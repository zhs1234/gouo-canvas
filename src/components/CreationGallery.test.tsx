import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { expect, it } from 'vitest'
import CreationGallery from './CreationGallery'

function renderGallery(disabled = false) {
  return renderToStaticMarkup(<MemoryRouter><CreationGallery disabled={disabled} onApply={() => {}} /></MemoryRouter>)
}

it('展示四张精选示例，提供分类、轮换和完整灵感库入口', () => {
  const html = renderGallery()
  expect(html.match(/<img /g)).toHaveLength(4)
  expect(html).toContain('填入商品商业视觉模板')
  expect(html).toContain('aria-pressed="true">精选')
  expect(html).toContain('换一组')
  expect(html).toContain('href="/inspiration"')
})

it('忙碌时禁用模板填入，保留分类浏览', () => {
  const html = renderGallery(true)
  expect(html.match(/<button [^>]*disabled=""/g)).toHaveLength(4)
  expect(html).not.toContain('type="submit"')
})
