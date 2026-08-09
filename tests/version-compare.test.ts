import { describe, expect, it } from 'vitest'
import { parseVersion, compareVersions } from '../src/shared/version-compare'

describe('parseVersion', () => {
  it('解析标准版本', () => {
    expect(parseVersion('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] })
  })

  it('接受 v 前缀', () => {
    expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] })
  })

  it('解析 pre-release 后缀', () => {
    expect(parseVersion('1.2.3-beta.1')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ['beta', '1'] })
  })

  it('解析 dev 占位符', () => {
    expect(parseVersion('0.0.0-dev')).toEqual({ major: 0, minor: 0, patch: 0, prerelease: ['dev'] })
  })

  it('垃圾串与空串返回 null', () => {
    expect(parseVersion('abc')).toBeNull()
    expect(parseVersion('')).toBeNull()
    expect(parseVersion('1.2')).toBeNull()
    expect(parseVersion('v1.2.x')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('相等返回 0', () => {
    expect(compareVersions('1.2.3', 'v1.2.3')).toBe(0)
  })

  it('patch 提升返回 1', () => {
    expect(compareVersions('1.2.4', '1.2.3')).toBe(1)
    expect(compareVersions('1.2.3', '1.2.4')).toBe(-1)
  })

  it('minor/major 提升', () => {
    expect(compareVersions('1.3.0', '1.2.9')).toBe(1)
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1)
  })

  it('正式版大于 pre-release', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(1)
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1)
  })

  it('dev 占位符小于正式版', () => {
    expect(compareVersions('1.0.0', '0.0.0-dev')).toBe(1)
    expect(compareVersions('0.0.0-dev', '1.0.0')).toBe(-1)
  })

  it('pre-release 数值段按数值比较', () => {
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBe(1)
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBe(-1)
  })

  it('pre-release 数字段小于字母段', () => {
    expect(compareVersions('1.0.0-beta.1', '1.0.0-beta.alpha')).toBe(-1)
  })

  it('无法解析时返回 0（静默不提示）', () => {
    expect(compareVersions('garbage', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.0', 'garbage')).toBe(0)
  })
})
