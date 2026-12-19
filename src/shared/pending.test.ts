import { describe, expect, it } from 'vitest'
import { elapsedSeconds } from './pending'

describe('elapsedSeconds', () => {
  it('computes non-negative whole seconds', () => {
    expect(elapsedSeconds(1000, 1000)).toBe(0)
    expect(elapsedSeconds(1000, 1999)).toBe(0)
    expect(elapsedSeconds(1000, 2000)).toBe(1)
    expect(elapsedSeconds(1000, 9500)).toBe(8)
    expect(elapsedSeconds(5000, 4000)).toBe(0)
  })
})
