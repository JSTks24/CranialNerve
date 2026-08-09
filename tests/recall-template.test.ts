import { describe, expect, it } from 'vitest'
import { buildRecallCardHtml, recomputeTimeDeltas } from '../src/ui/recall-card/template'
import type { RecallCardPayload } from '../src/shared/types/recall-card'

const payload: RecallCardPayload = {
  v: 1,
  items: [
    {
      key: 'CN0001',
      timeDeltaText: '3 天前',
      timeStart: '7月28日',
      timeEnd: '7月29日',
      location: '咖啡馆',
      summary: '主角与友人重逢',
    },
    {
      key: 'CN0002',
      timeDeltaText: '昨天',
      timeStart: '7月30日',
      timeEnd: '7月30日',
      location: '海港',
      summary: '雨夜追车',
    },
  ],
}

describe('buildRecallCardHtml', () => {
  it('包含卡片容器与本回合输入标签', () => {
    const html = buildRecallCardHtml(payload, '我今天去了咖啡馆')
    expect(html).toContain('class="cn-recall-card"')
    expect(html).toContain('本回合输入')
  })

  it('条数文案正确', () => {
    const html = buildRecallCardHtml(payload, 'x')
    expect(html).toContain('2 条记忆')
  })

  it('首个 tab radio 选中，其余不选中', () => {
    const html = buildRecallCardHtml(payload, 'x')
    const radios = html.match(/<input[^>]*class="cn-recall-tabs__radio"[^>]*>/g) ?? []
    expect(radios).toHaveLength(2)
    expect(radios[0]).toContain('checked')
    expect(radios[1]).not.toContain('checked')
  })

  it('每个条目 key/时间/地点都渲染', () => {
    const html = buildRecallCardHtml(payload, 'x')
    expect(html).toContain('CN0001')
    expect(html).toContain('CN0002')
    expect(html).toContain('3 天前')
    expect(html).toContain('咖啡馆')
    expect(html).toContain('主角与友人重逢')
  })

  it('userText 与条目内容被 escape', () => {
    const html = buildRecallCardHtml(payload, '<script>alert(1)</script>"注入"')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    const evilPayload: RecallCardPayload = {
      v: 1,
      items: [{ ...payload.items[0]!, summary: '<img src=x onerror=alert(1)>' }],
    }
    const html2 = buildRecallCardHtml(evilPayload, 'x')
    expect(html2).not.toContain('<img src=x')
    expect(html2).toContain('&lt;img src=x')
  })

  it('ISO 时间渲染为中文全式而非原始字符串', () => {
    const isoPayload: RecallCardPayload = {
      v: 1,
      items: [{ ...payload.items[0]!, timeStart: '2026-08-05T14:30', timeEnd: '2026-08-05T16:00' }],
    }
    const html = buildRecallCardHtml(isoPayload, 'x')
    expect(html).toContain('2026年8月5日 14:30')
    expect(html).toContain('2026年8月5日 16:00')
    expect(html).not.toContain('2026-08-05T14:30')
    expect(html).not.toContain('2026-08-05T16:00')
  })

  it('radio group 带 uid 互不干扰', () => {
    const a = buildRecallCardHtml(payload, 'x')
    const b = buildRecallCardHtml(payload, 'x')
    const nameA = a.match(/name="(r-[^"]+)"/)![1]
    const nameB = b.match(/name="(r-[^"]+)"/)![1]
    expect(nameA).not.toBe(nameB)
  })
})

describe('recomputeTimeDeltas', () => {
  it('按基准重算 timeDeltaText，旧固化文案被覆盖', () => {
    const p: RecallCardPayload = {
      v: 1,
      items: [
        { key: 'CN0001', timeDeltaText: '刚刚', timeStart: '2024-03-15T09:30', timeEnd: '', location: '', summary: '' },
        { key: 'CN0002', timeDeltaText: '刚刚', timeStart: '2024-03-15T10:00', timeEnd: '', location: '', summary: '' },
      ],
    }
    const out = recomputeTimeDeltas(p, '2024-03-15T10:30', 't1')
    expect(out.items[0]!.timeDeltaText).toBe('1小时前')
    expect(out.items[1]!.timeDeltaText).toBe('30分钟前')
  })

  it('时间解析失败（时间不明）时保留原文案不劣化', () => {
    const p: RecallCardPayload = {
      v: 1,
      items: [{ key: 'CN0001', timeDeltaText: '刚刚', timeStart: '7月28日', timeEnd: '', location: '', summary: '' }],
    }
    const out = recomputeTimeDeltas(p, '2024-03-15T10:30', 't1')
    expect(out.items[0]!.timeDeltaText).toBe('刚刚')
  })

  it('不修改原 payload', () => {
    const p: RecallCardPayload = {
      v: 1,
      items: [{ key: 'CN0001', timeDeltaText: '刚刚', timeStart: '2024-03-15T09:30', timeEnd: '', location: '', summary: '' }],
    }
    const out = recomputeTimeDeltas(p, '2024-03-15T10:30', 't1')
    expect(out).not.toBe(p)
    expect(out.items[0]).not.toBe(p.items[0])
    expect(p.items[0]!.timeDeltaText).toBe('刚刚')
  })

  it('无时间条目重算为时间不明时保留原值', () => {
    const p: RecallCardPayload = {
      v: 1,
      items: [{ key: 'CN0001', timeDeltaText: '昨天', timeStart: '', timeEnd: '', location: '', summary: '' }],
    }
    const out = recomputeTimeDeltas(p, '2024-03-15T10:30', 't1')
    expect(out.items[0]!.timeDeltaText).toBe('昨天')
  })
})

describe('buildRecallCardHtml faded', () => {
  it('faded 保留头尾、中间替换为淡化块', () => {
    const html = buildRecallCardHtml(payload, '我今天去了咖啡馆', true)
    expect(html).toContain('class="cn-recall-card"')
    expect(html).toContain('CranialNerve')
    expect(html).toContain('2 条记忆')
    expect(html).toContain('本回合输入')
    expect(html).toContain('我今天去了咖啡馆')
    expect(html).toContain('cn-recall-card__faded')
    expect(html).toContain('楼层久远，记忆随风而去')
    expect(html).not.toContain('cn-recall-tabs')
  })
})
