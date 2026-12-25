import { act, waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import type { FakePreferencesApi } from '../format/fake-preferences-api.ts'
import { rememberZone } from '../format/remembered-zone.ts'
import { settle } from './settle.ts'

/** Пояс человека `userId` сменили в другой вкладке, и эта вкладка его уже перечитала. */
export async function zoneFromOtherTab(
  preferences: FakePreferencesApi,
  userId: string,
  zone: string | null,
) {
  const before = preferences.reads.length
  preferences.saved.timeZone = zone
  await act(async () => {
    rememberZone(userId, zone)
    window.dispatchEvent(new Event('storage'))
  })
  await waitFor(() => expect(preferences.reads.length).toBeGreaterThan(before))
  await settle()
}
