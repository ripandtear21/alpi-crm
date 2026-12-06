import {
  isSafeNoteLink,
  type NoteImageRef,
  parseNoteImageSrc,
  sanitizeNoteHtml,
} from '@alpi/shared'
import { type ReactNode, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { cx } from '../../ui/cx.ts'
import type { NoteImages } from './note-editor.tsx'
import { usePreview } from './note-image.ts'
import './note-editor.css'

// Показ заметки с форматированием (тикет crm-pipedrive-look/45, пункт 6): текст ещё раз проходит
// sanitizeNoteHtml (вторая линия защиты) и превращается в элементы React из белого списка — без
// dangerouslySetInnerHTML. Разбор — DOMParser: документ без окна, картинки и скрипты в нём не
// грузятся и не исполняются. Ссылки — синие, в новой вкладке с rel="noopener noreferrer
// nofollow". Картинка — превью файла CRM (содержимое — `images.load`): по ширине ленты, не выше
// 240 px, нажатие открывает файл в новой вкладке; файл удалён или недоступен — подпись
// «Зображення недоступне». Внешних адресов картинок в очищенном тексте нет, браузер их не
// запрашивает.

export interface NoteHtmlProps {
  /** HTML заметки, как его отдал API. */
  html: string
  /** Без него картинки — подпись «Зображення недоступне». */
  images?: Pick<NoteImages, 'load'>
  className?: string
}

/** Теги белого списка, которые показываются как есть (ссылка и картинка — отдельно). */
const PLAIN_TAGS = new Set([
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'ul',
  'ol',
  'li',
  'blockquote',
])

export function NoteHtml({ html, images, className }: NoteHtmlProps) {
  const content = useMemo(() => {
    const doc = new DOMParser().parseFromString(sanitizeNoteHtml(html), 'text/html')
    return renderChildren(doc.body, images, 'n')
  }, [html, images])
  return <div className={cx('note-html', className)}>{content}</div>
}

function renderChildren(
  parent: Node,
  images: Pick<NoteImages, 'load'> | undefined,
  key: string,
): ReactNode[] {
  return [...parent.childNodes].map((node, index) => renderNode(node, images, `${key}.${index}`))
}

function renderNode(
  node: Node,
  images: Pick<NoteImages, 'load'> | undefined,
  key: string,
): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const element = node as Element
  const tag = element.tagName.toLowerCase()
  const children = renderChildren(element, images, key)
  if (tag === 'a') {
    const href = element.getAttribute('href') ?? undefined
    if (!isSafeNoteLink(href)) return <span key={key}>{children}</span>
    return (
      <a
        key={key}
        className="note-html__link"
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        {children}
      </a>
    )
  }
  if (tag === 'img') {
    const ref = parseNoteImageSrc(element.getAttribute('src') ?? '')
    return ref ? (
      <NoteImage key={key} imageRef={ref} alt={element.getAttribute('alt') ?? ''} images={images} />
    ) : null
  }
  if (PLAIN_TAGS.has(tag)) {
    const Tag = tag as 'p'
    return tag === 'br' ? <br key={key} /> : <Tag key={key}>{children}</Tag>
  }
  return children
}

function NoteImage({
  imageRef,
  alt,
  images,
}: {
  imageRef: NoteImageRef
  alt: string
  images: Pick<NoteImages, 'load'> | undefined
}) {
  const { t } = useTranslation('timeline')
  const [preview, broken] = usePreview(images, imageRef)
  if (preview.state === 'missing') {
    return <span className="note-html__missing">{t('image.unavailable')}</span>
  }
  if (preview.state === 'loading') {
    return <span className="note-html__image note-html__image--loading" aria-hidden="true" />
  }
  return (
    <a
      className="note-html__image-link"
      href={preview.url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={alt ? t('image.openNamed', { name: alt }) : t('image.open')}
    >
      <img className="note-html__image" src={preview.url} alt={alt} onError={broken} />
    </a>
  )
}
