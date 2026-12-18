import { describe, expect, it } from 'vitest'
import { checkSyncAddress, syncDirectory, syncInputFromSaved, syncUrlFromInput } from '../app/sync'
import { isSyncFolderUrl, syncAddressInput, syncFolderUrl } from './folder'

describe('syncFolderUrl', () => {
  it('appends sprig/ to the parent directory, with or without a trailing slash', () => {
    expect(syncFolderUrl('https://dav.example.com/dav/')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncFolderUrl('https://dav.example.com/dav')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncFolderUrl('  https://dav.example.com/dav//  ')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncFolderUrl('https://dav.example.com')).toBe('https://dav.example.com/sprig/')
    expect(syncFolderUrl('https://dav.example.com/')).toBe('https://dav.example.com/sprig/')
    expect(syncFolderUrl('http://127.0.0.1:8080/remote.php/dav/files/u/')).toBe('http://127.0.0.1:8080/remote.php/dav/files/u/sprig/')
  })

  it('does not append sprig/ again to an address that already ends in sprig', () => {
    expect(syncFolderUrl('https://dav.example.com/dav/sprig/')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncFolderUrl('https://dav.example.com/dav/sprig')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncFolderUrl('https://dav.example.com/sprig')).toBe('https://dav.example.com/sprig/')
  })

  it('compares the folder name exactly', () => {
    expect(syncFolderUrl('https://dav.example.com/Sprig/')).toBe('https://dav.example.com/Sprig/sprig/')
    expect(syncFolderUrl('https://dav.example.com/sprig-data/')).toBe('https://dav.example.com/sprig-data/sprig/')
    expect(isSyncFolderUrl('https://dav.example.com/a/sprig/')).toBe(true)
    expect(isSyncFolderUrl('https://dav.example.com/sprig-data/')).toBe(false)
    expect(isSyncFolderUrl('https://dav.example.com/')).toBe(false)
  })

  it('returns null for empty or unparsable input', () => {
    expect(syncFolderUrl('')).toBeNull()
    expect(syncFolderUrl('   ')).toBeNull()
    expect(syncFolderUrl('dav.example.com/dav')).toBeNull()
  })
})

describe('syncAddressInput', () => {
  it('shows the parent directory for a saved sprig/ folder', () => {
    expect(syncAddressInput('https://dav.example.com/dav/sprig/')).toEqual({ kind: 'parent', value: 'https://dav.example.com/dav/' })
    expect(syncAddressInput('https://dav.example.com/dav/sprig')).toEqual({ kind: 'parent', value: 'https://dav.example.com/dav/' })
    expect(syncAddressInput('https://dav.example.com/sprig/')).toEqual({ kind: 'parent', value: 'https://dav.example.com/' })
  })

  it('shows the full folder when removing one level would not map back to it', () => {
    expect(syncAddressInput('https://dav.example.com/sprig/sprig/')).toEqual({ kind: 'folder', value: 'https://dav.example.com/sprig/sprig/' })
  })

  it('shows a custom directory saved by an older version unchanged', () => {
    expect(syncAddressInput('https://dav.example.com/my-notes/')).toEqual({ kind: 'custom', value: 'https://dav.example.com/my-notes/' })
    expect(syncAddressInput('https://dav.example.com/my-notes')).toEqual({ kind: 'custom', value: 'https://dav.example.com/my-notes' })
    expect(syncAddressInput('')).toEqual({ kind: 'none', value: '' })
  })

  it('maps every shown value back to the saved directory', () => {
    const saved = [
      'https://dav.example.com/dav/sprig/',
      'https://dav.example.com/dav/sprig',
      'https://dav.example.com/sprig/',
      'https://dav.example.com/sprig/sprig/',
      'https://dav.example.com/my-notes/',
      'https://dav.example.com/my-notes',
      'http://localhost:9000/Sprig/',
    ]
    for (const url of saved) {
      expect(syncDirectory(syncUrlFromInput(syncInputFromSaved(url), url))).toBe(syncDirectory(url))
    }
  })
})

describe('syncUrlFromInput', () => {
  const custom = 'https://dav.example.com/my-notes/'

  it('keeps a custom directory saved by an older version while its address is unchanged', () => {
    expect(syncUrlFromInput(custom, custom)).toBe(custom)
    expect(syncUrlFromInput('https://dav.example.com/my-notes', custom)).toBe(custom)
    expect(syncUrlFromInput('https://DAV.example.com:443/my-notes/', custom)).toBe(custom)
  })

  it('uses the sprig/ folder of any other address', () => {
    expect(syncUrlFromInput('https://dav.example.com/other/', custom)).toBe('https://dav.example.com/other/sprig/')
    expect(syncUrlFromInput('https://dav.example.com/dav/', '')).toBe('https://dav.example.com/dav/sprig/')
    expect(syncUrlFromInput('https://dav.example.com/dav/sprig/', '')).toBe('https://dav.example.com/dav/sprig/')
  })

  it('turns sync off for empty input and passes invalid input through for the address check', () => {
    expect(syncUrlFromInput('  ', custom)).toBe('')
    expect(syncUrlFromInput(' not a url ', custom)).toBe('not a url')
  })
})

describe('checkSyncAddress', () => {
  it('rejects what the sync request would reject', () => {
    expect(checkSyncAddress('https://dav.example.com/dav/')).toBeNull()
    expect(checkSyncAddress('http://127.0.0.1:8080/')).toBeNull()
    expect(checkSyncAddress('http://dav.example.com/')).toBe('只支持 HTTPS 地址，或本机回环地址的 HTTP')
    expect(checkSyncAddress('https://u:p@dav.example.com/')).toBe('地址中不能包含用户名或密码')
    expect(checkSyncAddress('https://dav.example.com/dav/?x=1')).toBe('地址中不能包含查询参数或 # 片段')
    expect(checkSyncAddress('https://dav.example.com/dav/#top')).toBe('地址中不能包含查询参数或 # 片段')
  })
})
