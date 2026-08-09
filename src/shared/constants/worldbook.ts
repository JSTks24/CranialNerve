import type { TablePlacement } from '@shared/types/table'

export const CHRONICLE_KEY_PREFIX = 'CN'
export const CHRONICLE_KEY_PAD = 4

export const CN_WORLD_BOOK_NAME = 'CranialNerve_WorldBook' as const
export const LEGACY_BOOK_PREFIX = 'CN_Data_' as const
export const CN_DEBUG_BOOK_NAME = 'CranialNerve_Debug' as const

export const WORLDINFO_POSITION_BEFORE = 0
export const WORLDINFO_POSITION_AFTER = 1
export const WORLDINFO_POSITION_AT_DEPTH = 4

export function normalizeWiPosition(position: number | string | undefined): number {
  if (typeof position === 'number') return position
  if (position === 'before_character_definition') return WORLDINFO_POSITION_BEFORE
  if (position === 'after_character_definition') return WORLDINFO_POSITION_AFTER
  return WORLDINFO_POSITION_AT_DEPTH
}

export const WORLDBOOK_ORDER_MIN = 10000
export const WORLDBOOK_ORDER_MAX = 99999

export const DEFAULT_ENTRY_PLACEMENT: TablePlacement = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000
}

export const CHRONICLE_ENTRY_PLACEMENT: TablePlacement = {
  position: 'at_depth_as_system',
  depth: 9999,
  order: 99987
}
