import { describe, expect, it } from 'vitest'
import { removeCNRegexScripts } from '../src/core/regex-scripts'

function script(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    scriptName: 'x',
    findRegex: '',
    replaceRegex: '',
    ...overrides,
  }
}

describe('removeCNRegexScripts 前缀+指纹双条件（M7 修复）', () => {
  it('前缀匹配且含 CN_recall_ui 标记的脚本被移除', () => {
    const arr = [
      script({ scriptName: 'CranialNerve - 召回防污染', findRegex: '((CN_recall_ui))' }),
      script({ scriptName: 'CN - 健忘症', replaceRegex: 'CN_recall_ui' }),
    ]
    expect(removeCNRegexScripts(arr)).toHaveLength(0)
  })

  it('前缀匹配但无 CN 标记的用户脚本保留', () => {
    const arr = [
      script({ scriptName: 'CranialNerve - 我的自定义', findRegex: '(foo)' }),
      script({ scriptName: 'CN - 自用', replaceRegex: 'bar' }),
    ]
    expect(removeCNRegexScripts(arr)).toHaveLength(2)
  })

  it('无前缀但含标记的脚本保留（不越权删除）', () => {
    const arr = [script({ scriptName: '我的脚本', findRegex: 'CN_recall_ui' })]
    expect(removeCNRegexScripts(arr)).toHaveLength(1)
  })

  it('非数组返回空数组', () => {
    expect(removeCNRegexScripts(null as never)).toEqual([])
    expect(removeCNRegexScripts(undefined as never)).toEqual([])
  })

  it('缺字段的脚本安全保留', () => {
    const arr = [{ scriptName: 'CranialNerve - x' }]
    expect(removeCNRegexScripts(arr)).toHaveLength(1)
  })
})
