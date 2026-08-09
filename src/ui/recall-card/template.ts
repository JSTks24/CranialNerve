import type { RecallCardPayload, RecallCardItem } from '@shared/types/recall-card'
import { formatDisplayTime, computeTimeDelta } from '@core/time'

export function recomputeTimeDeltas(
  payload: RecallCardPayload,
  referenceTime: string,
  chatToken: string
): RecallCardPayload {
  return {
    v: 1,
    items: payload.items.map((item) => recomputeItemDelta(item, referenceTime, chatToken)),
  }
}

function recomputeItemDelta(item: RecallCardItem, referenceTime: string, chatToken: string): RecallCardItem {
  const delta = computeTimeDelta(
    chatToken,
    {
      key: item.key,
      timeStart: item.timeStart.length > 0 ? item.timeStart : undefined,
      timeEnd: item.timeEnd.length > 0 ? item.timeEnd : undefined,
      content: {},
    },
    referenceTime
  )
  if (delta === '时间不明') {
    return item
  }
  return { ...item, timeDeltaText: delta }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function svgIcon(cls: string, paths: string): string {
  return (
    `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`
  )
}

const BRAIN_PATHS =
  '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/>' +
  '<path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>' +
  '<path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/>' +
  '<path d="M12 13v8"/>'
const FEATHER_PATHS =
  '<path d="M12.67 19a2 2 0 0 0 1.416-.588l6.154-6.172a6 6 0 0 0-8.49-8.49L5.586 9.914A2 2 0 0 0 5 11.328V18a1 1 0 0 0 1.53.848"/>' +
  '<path d="M16 8 2 22"/>' +
  '<path d="M17.5 15H9"/>'

export function buildRecallCardHtml(payload: RecallCardPayload, userText: string, faded = false): string {
  const items = payload.items
  const countText = `${items.length} 条记忆`
  const head = `<div class="cn-recall-card__head">${svgIcon('cn-recall-card__icon', BRAIN_PATHS)}<span class="cn-recall-card__brand">CranialNerve</span><span class="cn-recall-card__count">${countText}</span></div>`

  let body: string
  if (faded) {
    body = `<div class="cn-recall-card__faded">${svgIcon('cn-recall-card__faded-icon', FEATHER_PATHS)}<span class="cn-recall-card__faded-text">楼层久远，记忆随风而去</span></div>`
  } else {
    const uid = Math.random().toString(36).slice(2, 10)
    let tabsHtml = ''
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item) {
        continue
      }
      const checked = i === 0 ? ' checked' : ''
      const rid = `r-${uid}-${i}`

      tabsHtml += `<input type="radio" name="r-${uid}" id="${rid}" class="cn-recall-tabs__radio"${checked}>`
      tabsHtml += `<label for="${rid}" class="cn-recall-tab">`
      tabsHtml += `<span class="cn-recall-tab__key">${escapeHtml(item.key)}</span>`
      tabsHtml += `<span class="cn-recall-tab__time">${escapeHtml(item.timeDeltaText)}</span>`
      tabsHtml += `</label>`

      const timeRange = [formatDisplayTime(item.timeStart), formatDisplayTime(item.timeEnd)].filter((s): s is string => !!s)
      let meta = ''
      if (timeRange.length > 0) {
        meta += `<span class="cn-recall-meta__chip"><span class="cn-recall-meta__label">时间</span>${escapeHtml(timeRange.join(' ~ '))}</span>`
      }
      if (item.location.length > 0) {
        meta += `<span class="cn-recall-meta__chip"><span class="cn-recall-meta__label">地点</span>${escapeHtml(item.location)}</span>`
      }

      tabsHtml += `<div class="cn-recall-panel">`
      if (meta.length > 0) {
        tabsHtml += `<div class="cn-recall-meta">${meta}</div>`
      }
      if (item.summary.length > 0) {
        tabsHtml += `<p class="cn-recall-summary">${escapeHtml(item.summary)}</p>`
      }
      tabsHtml += `</div>`
    }
    body = `<div class="cn-recall-tabs">${tabsHtml}</div>`
  }

  return (
    `<div class="cn-recall-card">` +
    head +
    body +
    `<div class="cn-recall-card__message"><span class="cn-recall-card__tag">本回合输入</span>${escapeHtml(userText)}</div>` +
    `</div>`
  )
}

export function buildOpeningCardHtml(userText: string): string {
  const head = `<div class="cn-recall-card__head">${svgIcon('cn-recall-card__icon', BRAIN_PATHS)}<span class="cn-recall-card__brand">CranialNerve</span></div>`
  const body = `<div class="cn-recall-card__opening">${svgIcon('cn-recall-card__opening-icon', BRAIN_PATHS)}<span class="cn-recall-card__opening-text">故事的序幕，由你亲手揭开</span></div>`
  return (
    `<div class="cn-recall-card">` +
    head +
    body +
    `<div class="cn-recall-card__message"><span class="cn-recall-card__tag">本回合输入</span>${escapeHtml(userText)}</div>` +
    `</div>`
  )
}
