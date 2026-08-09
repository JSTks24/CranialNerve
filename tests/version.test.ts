import { describe, expect, it } from 'vitest'
import { VERSION } from '../src/shared/version'

describe('VERSION', () => {
  it('本地构建回退 0.0.0-dev（vite define 注入生效）', () => {
    expect(VERSION).toBe('0.0.0-dev')
  })
})
