import { describe, expect, it, beforeEach } from 'vitest'
import {
  normalizeTimeString,
  formatDisplayTime,
  resolveStoryNowTime,
  computeTimeDelta,
  validateTimeRegistration,
  registerTimeCalculator,
  registerTimePrompt,
  clearTimeRegistration
} from '../src/core/time'
import { getAllLogs, clearLogs } from '../src/shared/log-buffer'
import type { ChronicleEntry } from '../src/shared/types/worldbook'

function entry(timeStart?: string, timeEnd?: string): ChronicleEntry {
  return { key: 'k1', timeStart, timeEnd, content: { summary: 's', location: 'l' } }
}

describe('normalizeTimeString', () => {
  it('斜杠日期归一为 ISO', () => {
    expect(normalizeTimeString('2024/3/5 14:00')).toBe('2024-03-05T14:00')
  })

  it('纯日期补本地午夜', () => {
    expect(normalizeTimeString('2024-03-15')).toBe('2024-03-15T00:00')
  })

  it('空格分隔转 T，秒保留', () => {
    expect(normalizeTimeString('2024-03-15 14:30:00')).toBe('2024-03-15T14:30:00')
  })

  it('单数字时分补零', () => {
    expect(normalizeTimeString('2024-3-5 8:5')).toBe('2024-03-05T08:05')
  })

  it('Z 与时区偏移保留', () => {
    expect(normalizeTimeString('2024-03-15T14:00Z')).toBe('2024-03-15T14:00Z')
    expect(normalizeTimeString('2024/3/5 8:00+08:00')).toBe('2024-03-05T08:00+08:00')
  })

  it('毫秒保留', () => {
    expect(normalizeTimeString('2024-03-15T14:00:00.123Z')).toBe('2024-03-15T14:00:00.123Z')
  })

  it('无效输入原样返回', () => {
    expect(normalizeTimeString('三月十五日')).toBe('三月十五日')
    expect(normalizeTimeString('')).toBe('')
    expect(normalizeTimeString(undefined)).toBeUndefined()
  })
})

describe('formatDisplayTime', () => {
  it('标准 ISO 转中文全式', () => {
    expect(formatDisplayTime('2026-08-05T14:30')).toBe('2026年8月5日 14:30')
  })

  it('纯日期（经 normalize 补 00:00）省略时刻', () => {
    expect(formatDisplayTime('2026-8-5')).toBe('2026年8月5日')
  })

  it('T00:00 时刻省略', () => {
    expect(formatDisplayTime('2026-08-05T00:00')).toBe('2026年8月5日')
  })

  it('秒被省略', () => {
    expect(formatDisplayTime('2026-08-05T14:30:45')).toBe('2026年8月5日 14:30')
  })

  it('斜杠写法经归一化后转中文全式', () => {
    expect(formatDisplayTime('2026/08/05 14:30')).toBe('2026年8月5日 14:30')
  })

  it('单数字月日补零后去前导零', () => {
    expect(formatDisplayTime('2026-3-5T8:5')).toBe('2026年3月5日 8:05')
  })

  it('自然语言原样返回', () => {
    expect(formatDisplayTime('7月28日')).toBe('7月28日')
  })

  it('空与无效输入原样返回', () => {
    expect(formatDisplayTime('')).toBe('')
    expect(formatDisplayTime(undefined)).toBeUndefined()
    expect(formatDisplayTime('三月十五日')).toBe('三月十五日')
  })
})

describe('resolveStoryNowTime', () => {
  it('纯日期按本地午夜参与比较（同一天内早于早上 7 点）', () => {
    const entries = [entry(undefined, '2024-03-15'), entry('2024-03-15T07:00', undefined)]
    expect(resolveStoryNowTime(entries)).toBe('2024-03-15T07:00')
  })

  it('取归一化后最晚时间', () => {
    const entries = [entry('2024-03-14T20:00', undefined), entry('2024-03-15', undefined)]
    expect(resolveStoryNowTime(entries)).toBe('2024-03-15T00:00')
  })

  it('仅一条远期时间直接采用', () => {
    expect(resolveStoryNowTime([entry('2099-01-01', undefined)])).toBe('2099-01-01T00:00')
  })

  it('日差不超过 366 天不剔除', () => {
    const entries = [entry('2025-01-01', undefined), entry('2024-01-02', undefined)]
    expect(resolveStoryNowTime(entries)).toBe('2025-01-01T00:00')
  })

  it('日差超 366 天剔除远期离群值', () => {
    const entries = [entry('2099-01-01', undefined), entry('2024-06-01', undefined), entry('2024-05-01', undefined)]
    expect(resolveStoryNowTime(entries)).toBe('2024-06-01T00:00')
  })

  it('多级离群值迭代剔除', () => {
    const entries = [entry('2099-01-01', undefined), entry('2097-01-01', undefined), entry('2024-06-01', undefined)]
    expect(resolveStoryNowTime(entries)).toBe('2024-06-01T00:00')
  })

  it('全部无效时间返回 undefined', () => {
    expect(resolveStoryNowTime([entry('三月十五日', undefined)])).toBeUndefined()
  })
})

describe('computeTimeDelta 默认算法', () => {
  beforeEach(() => {
    clearLogs()
  })

  it('未来', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T10:00', undefined), '2024-03-15T09:00')).toBe('未来')
  })

  it('跨午夜 1 小时显示昨天而非刚刚', () => {
    expect(computeTimeDelta('t1', entry('2024-03-14T23:30', undefined), '2024-03-15T00:30')).toBe('昨天')
  })

  it('同日 1 分钟内显示刚刚', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:59:30', undefined), '2024-03-15T10:00')).toBe('刚刚')
  })

  it('同日恰 1 分钟显示 1分钟前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:59', undefined), '2024-03-15T10:00')).toBe('1分钟前')
  })

  it('同日 30 分钟显示 30分钟前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:30', undefined), '2024-03-15T10:00')).toBe('30分钟前')
  })

  it('同日 59 分钟显示 59分钟前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:01', undefined), '2024-03-15T10:00')).toBe('59分钟前')
  })

  it('同日恰 1 小时显示 1小时前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:00', undefined), '2024-03-15T10:00')).toBe('1小时前')
  })

  it('同日 3 小时显示 3小时前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T09:00', undefined), '2024-03-15T12:00')).toBe('3小时前')
  })

  it('同日 23 小时显示 23小时前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-15T00:59', undefined), '2024-03-15T23:59')).toBe('23小时前')
  })

  it('日历差 30 天显示 1月前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-16', undefined), '2024-04-15T10:00')).toBe('1月前')
  })

  it('日历差 365 天显示 1年前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-16', undefined), '2025-03-16T10:00')).toBe('1年前')
  })

  it('前天', () => {
    expect(computeTimeDelta('t1', entry('2024-03-13T12:00', undefined), '2024-03-15T10:00')).toBe('前天')
  })

  it('N天前', () => {
    expect(computeTimeDelta('t1', entry('2024-03-08T12:00', undefined), '2024-03-15T10:00')).toBe('7天前')
  })

  it('时间解析失败显示时间不明', () => {
    expect(computeTimeDelta('t1', entry(undefined, undefined), '2024-03-15T10:00')).toBe('时间不明')
  })

  it('斜杠格式经归一化后正常计算', () => {
    expect(computeTimeDelta('t1', entry('2024/3/14 23:30', undefined), '2024-03-15T00:30')).toBe('昨天')
  })
})

describe('validateTimeRegistration', () => {
  beforeEach(() => {
    clearLogs()
  })

  it('不对称注册不抛错，记 warn 日志', () => {
    const tok = `tok-${Date.now()}`
    registerTimeCalculator(tok, () => '刚刚')
    registerTimePrompt(tok, null)
    expect(() => validateTimeRegistration(tok)).not.toThrow()
    const logs = getAllLogs()
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('必须成对'))).toBe(true)
    clearTimeRegistration(tok)
  })

  it('成对注册不报错', () => {
    const tok = `tok-${Date.now()}`
    registerTimeCalculator(tok, () => '刚刚')
    registerTimePrompt(tok, () => '格式')
    expect(() => validateTimeRegistration(tok)).not.toThrow()
    clearTimeRegistration(tok)
  })

  it('未注册不报错', () => {
    expect(() => validateTimeRegistration('no-such-token')).not.toThrow()
  })
})
