import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_IGNORE,
  cachePairsInput,
  cacheRestoreCommand,
  cacheStoreCommand,
  chmodExecCommand,
  chmodReadOnlyCommand,
  chmodWritableCommand,
  encodeIndex,
  hashCommand,
  hydrationManifestCommand,
  ignoreMatcher,
  INDEX_FILENAME,
  listCommand,
  mirrorDirName,
  mountKeyForMirrorDir,
  parseIndex,
  parseListOutput,
  parseScanRecords,
  pathListInput,
  probeCommand,
  quoteShellArg,
  resolveUnderRoot,
  stampCommand,
  uploadCommand,
  type IndexRow,
} from '../sync/paths.js'
import { InvalidMountKeyError, InvalidPathError } from '../validation.js'

const record = (sha: string, path: string) => `${sha}  ${path}\0`
const sha = (character: string) => character.repeat(64)
const listEntry = (...fields: string[]) => fields.map(field => `${field}\0`).join('')
const LIST_CLOCK = '1700000000.250000000'
const listOutput = (...entries: string[]) => `\0${LIST_CLOCK}\0${entries.join('')}`
const ENGINE_PROBE = 'sha256sum --version && find --version && xargs --version && date --version && touch --version'
const run = (command: string, input?: Buffer) => execFileSync('/bin/sh', ['-c', command], { input, encoding: 'utf8' })

test('mirror directory names encode the mount-key colon deterministically', () => {
  assert.equal(mirrorDirName('project:notes'), 'project%3Anotes')
  assert.equal(mirrorDirName('notes'), 'notes')
  assert.equal(mountKeyForMirrorDir('project%3Anotes'), 'project:notes')
  assert.equal(mountKeyForMirrorDir(mirrorDirName('a.b_c-d:e')), 'a.b_c-d:e')
})

test('mirror directory mapping rejects keys and directory names outside the ref charset', () => {
  assert.throws(() => mirrorDirName('Project:Notes'), InvalidMountKeyError)
  assert.throws(() => mirrorDirName('../escape'), InvalidMountKeyError)
  assert.throws(() => mountKeyForMirrorDir('project%2Fnotes'), InvalidMountKeyError)
  assert.throws(() => mountKeyForMirrorDir('..'), InvalidMountKeyError)
  assert.throws(() => mountKeyForMirrorDir('project%3anotes'), InvalidMountKeyError)
})

test('shell interpolation single-quotes every value including embedded quotes', () => {
  assert.equal(quoteShellArg('plain'), "'plain'")
  assert.equal(quoteShellArg("it's"), "'it'\\''s'")
  assert.equal(quoteShellArg('a b\nc'), "'a b\nc'")
  assert.equal(quoteShellArg('https://x/y?a=1&b=2'), "'https://x/y?a=1&b=2'")
})

test('root guard resolves strictly under the workspace root', () => {
  assert.equal(resolveUnderRoot('/work', 'mnt/a.txt'), '/work/mnt/a.txt')
  assert.equal(resolveUnderRoot('/work/', '/work/mnt/a.txt'), '/work/mnt/a.txt')
  assert.throws(() => resolveUnderRoot('/work', '../etc/passwd'), InvalidPathError)
  assert.throws(() => resolveUnderRoot('/work', '/etc/passwd'), InvalidPathError)
  assert.throws(() => resolveUnderRoot('/work', 'mnt/../../escape'), InvalidPathError)
  assert.throws(() => resolveUnderRoot('/work', '.'), InvalidPathError)
  assert.throws(() => resolveUnderRoot('/work', '/workshop/x'), InvalidPathError)
})

test('destructive execs refuse a mirror directory that does not resolve under the root', () => {
  assert.equal(chmodReadOnlyCommand('/work', 'notes'), "chmod -R a-w '/work/notes'")
  // The unfreeze is the exact inverse of the freeze over the two states the
  // mirror is allowed to be in: no write bit at all, or owner-write only. A
  // bare `u+w` would not undo `a-w`, and `a+w` would grant group and other a
  // write bit the engine never handed out.
  assert.equal(chmodWritableCommand('/work', 'notes'), "chmod -R a-w,u+w '/work/notes'")
  assert.throws(() => chmodReadOnlyCommand('/work', '../etc'), InvalidPathError)
  assert.throws(() => chmodReadOnlyCommand('/work', '/etc'), InvalidPathError)
  assert.throws(() => chmodWritableCommand('/work', '../etc'), InvalidPathError)
})

test('stamp command sets the stamp one granularity margin in the past, relative to the target clock', () => {
  // The stamp trails the scan start by one granularity margin: filesystem
  // timestamps come from a coarse clock, so an exact stamp silently loses
  // writes that land after it. Over-capture is a sha no-op (§7.4).
  assert.equal(stampCommand('/work'), "touch -d '1 second ago' '/work/.tuddofs-stamp'")
})

test('list command lists incrementally from the stamp with ignore pruning', () => {
  assert.equal(
    listCommand({
      root: '/work',
      mirrorDirs: ['notes', 'other'],
      changedSince: 'stamp',
      ignore: ['.git', 'node_modules'],
    }),
    "cd '/work' && { cat '.tuddofs/owner' 2>/dev/null; printf '\\0'; date +%s.%N | tr '\\n' '\\0'; } && " +
      "find 'notes' 'other' -ignore_readdir_race \\( -name '.git' -o -name 'node_modules' \\) -prune -o " +
      "\\( -type f -o -type l \\) -cnewer '.tuddofs-stamp' -printf '%y\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%p\\0'",
  )
})

test('list command with changedSince all prunes nothing and bounds nothing', () => {
  assert.equal(
    listCommand({ root: '/work', mirrorDirs: ['notes'], changedSince: 'all', ignore: [] }),
    "cd '/work' && { cat '.tuddofs/owner' 2>/dev/null; printf '\\0'; date +%s.%N | tr '\\n' '\\0'; } && " +
      "find 'notes' -ignore_readdir_race \\( -type f -o -type l \\) -printf '%y\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%p\\0'",
  )
})

test('list command with an epoch watermark bounds by its exact @seconds.millis instant', () => {
  assert.equal(
    listCommand({ root: '/work', mirrorDirs: ['notes'], changedSince: 1_700_000_000_050, ignore: [] }),
    "cd '/work' && { cat '.tuddofs/owner' 2>/dev/null; printf '\\0'; date +%s.%N | tr '\\n' '\\0'; } && " +
      "find 'notes' -ignore_readdir_race \\( -type f -o -type l \\) -newerct '@1700000000.050' -printf '%y\\0%s\\0%T@\\0%C@\\0%i\\0%m\\0%p\\0'",
  )
})

test('list command refuses ignore patterns that are not plain basename globs', () => {
  for (const pattern of ['a b', 'x;y', '$(id)', "it's", 'a/b']) {
    assert.throws(
      () => listCommand({ root: '/work', mirrorDirs: ['notes'], changedSince: 'all', ignore: [pattern] }),
      InvalidPathError,
      pattern,
    )
  }
})

test('hydration manifest claims the workspace for the owner in the same exec and refuses a malformed owner id', () => {
  const owner = '0b6c9f3e-1d2a-4c5b-8e7f-9a0b1c2d3e4f'
  assert.ok(
    hydrationManifestCommand('/work', owner).startsWith(
      `mkdir -p '/work/.tuddofs' && printf '%s' '${owner}' > '/work/.tuddofs/owner' && cd '/work' && `,
    ),
  )
  assert.throws(() => hydrationManifestCommand('/work', 'not-a-uuid'), InvalidPathError)
})

test('hydration manifest prints the persisted index after a NUL separator so a failed manifest still fails', () => {
  const command = hydrationManifestCommand('/work', '0b6c9f3e-1d2a-4c5b-8e7f-9a0b1c2d3e4f')
  assert.ok(command.endsWith(`&& printf '\\0' && { cat ${quoteShellArg(INDEX_FILENAME)} 2>/dev/null; true; }`))
})

test('index codec round-trips rows whose paths contain newlines, spaces and unicode', () => {
  const sha = 'a'.repeat(64)
  const rows: IndexRow[] = [
    { mountKey: 'notes', path: 'a\nb.md', sha256: sha, stat: '1700000000.000000001 42 0644' },
    { mountKey: 'notes', path: 'dir/with space/é.txt', sha256: sha, stat: '1700000001.5 7 0600' },
  ]
  assert.deepEqual(parseIndex(encodeIndex(rows).toString('utf8')), rows)
})

test('index codec encodes no rows as a bare header and parses that back to no rows', () => {
  assert.deepEqual(parseIndex(encodeIndex([]).toString('utf8')), [])
})

test('index codec refuses an empty, foreign or truncated index instead of trusting it', () => {
  const sha = 'b'.repeat(64)
  const valid = encodeIndex([{ mountKey: 'notes', path: 'a.md', sha256: sha, stat: '1 2 0644' }]).toString('utf8')
  assert.equal(parseIndex(''), undefined)
  assert.equal(parseIndex(valid.replace('tuddofs-index 1', 'tuddofs-index 2')), undefined)
  assert.equal(parseIndex(valid.slice(0, -1)), undefined)
  assert.equal(parseIndex(valid.replace(sha, 'B'.repeat(64))), undefined)
  assert.equal(parseIndex(valid.replace(sha, 'b'.repeat(63))), undefined)
})

test('hash command reads root-relative paths from stdin and never fails on vanished files', () => {
  assert.equal(hashCommand('/work'), "cd '/work' && { xargs -0 -r sha256sum --zero 2>/dev/null || true; }")
})

test('chmod exec command grants owner-execute to stdin paths only', () => {
  assert.equal(chmodExecCommand('/work'), "cd '/work' && xargs -0 -r chmod u+x --")
})

test('path list input normalises each path under the root and refuses escapes', () => {
  assert.deepEqual(
    pathListInput('/work', ['notes/a.md', '/work/notes//b.md']),
    Buffer.from('notes/a.md\0notes/b.md\0', 'utf8'),
  )
  assert.throws(() => pathListInput('/work', ['../x']), InvalidPathError)
  assert.throws(() => pathListInput('/work', ['/etc/x']), InvalidPathError)
})

test('ignore matcher applies basename globs to every segment of a kernel path', () => {
  const ignored = ignoreMatcher(['node_modules', '*.js', '?.md'])

  assert.equal(ignored('/src/node_modules/x.ts'), true)
  assert.equal(ignored('/a/b.js'), true)
  assert.equal(ignored('/x.md'), true)
  assert.equal(ignored('/xx.md'), false)
  assert.equal(ignored('/ajs'), false)
  assert.equal(ignored('/src/main.ts'), false)
  assert.equal(ignoreMatcher([])('/a/b'), false)
})

test('probe includes the listing and hashing binaries and direct-upload curl when requested', () => {
  assert.equal(probeCommand(), ENGINE_PROBE)
  assert.equal(probeCommand({ directUpload: true }), `${ENGINE_PROBE} && curl --version`)
})

test('probe omits target-specific binary checks when none are required', () => {
  assert.equal(probeCommand({ requiredBinaries: [] }), ENGINE_PROBE)
})

test('probe checks one required binary exactly once', () => {
  const command = probeCommand({ requiredBinaries: ['tar'] })
  assert.equal(command, `${ENGINE_PROBE} && tar --version`)
  assert.equal(command.match(/(?:^| && )tar --version(?:$| && )/gu)?.length, 1)
})

test('probe does not repeat an engine check that a target also requires', () => {
  assert.equal(probeCommand({ requiredBinaries: ['xargs'] }), ENGINE_PROBE)
})

test('probe checks several required binaries exactly once alongside engine checks', () => {
  const command = probeCommand({
    directUpload: true,
    requiredBinaries: ['tar', 'curl-config', 'xz'],
  })
  assert.equal(command, `${ENGINE_PROBE} && curl --version && tar --version && curl-config --version && xz --version`)
  for (const binary of ['tar', 'curl-config', 'xz']) {
    assert.equal(command.match(new RegExp(`(?:^| && )${binary} --version(?:$| && )`, 'gu'))?.length, 1)
  }
})

test('probe rejects shell metacharacters in required binary names', () => {
  assert.throws(() => probeCommand({ requiredBinaries: ['tar; echo INJECTED'] }), InvalidPathError)
})

test('list records map mirror paths to kernel paths with stat fingerprints', () => {
  const dirs = new Map([['notes', 'notes']])
  const output = listOutput(
    listEntry('f', '12', '1700000000.5', '1700000001.25', '42', '644', 'notes/a.md'),
    listEntry('f', '0', '1700000000', '1700000000', '43', '755', 'notes/run.sh'),
  )

  assert.deepEqual(parseListOutput(output, dirs), {
    owner: '',
    nowMs: 1_700_000_000_250,
    records: [
      {
        mountKey: 'notes',
        path: '/a.md',
        relative: 'notes/a.md',
        kind: 'file',
        sizeBytes: 12,
        stat: '12:1700000000.5:1700000001.25:42',
        ctimeMs: 1_700_000_001_250,
        mode: 0o644,
      },
      {
        mountKey: 'notes',
        path: '/run.sh',
        relative: 'notes/run.sh',
        kind: 'file',
        sizeBytes: 0,
        stat: '0:1700000000:1700000000:43',
        ctimeMs: 1_700_000_000_000,
        mode: 0o755,
      },
    ],
    invalid: [],
  })
})

test('list records carry the owner field and report symlinks as symlinks', () => {
  const dirs = new Map([['project%3Anotes', 'project:notes']])
  const output = `uid-7\0${LIST_CLOCK}\0${listEntry('l', '4', '1700000000', '1700000000', '9', '777', 'project%3Anotes/link.md')}`
  const result = parseListOutput(output, dirs)

  assert.equal(result.owner, 'uid-7')
  assert.equal(result.nowMs, 1_700_000_000_250)
  assert.equal(result.records.length, 1)
  assert.equal(result.records[0].mountKey, 'project:notes')
  assert.equal(result.records[0].kind, 'symlink')
  assert.equal(result.records[0].path, '/link.md')
})

test('list output with an empty owner and no records is a valid empty listing', () => {
  assert.deepEqual(parseListOutput(listOutput(), new Map([['notes', 'notes']])), {
    owner: '',
    nowMs: 1_700_000_000_250,
    records: [],
    invalid: [],
  })
})

test('list records reject every malformed field, path or framing instead of listing less', () => {
  const dirs = new Map([['notes', 'notes']])
  const good = ['f', '12', '1700000000', '1700000000', '42', '644', 'notes/a.md']
  const withField = (fields: string[], index: number, value: string): string[] =>
    fields.map((field, at) => (at === index ? value : field))
  const broken: [string, string][] = [
    ['a directory type', listOutput(listEntry(...withField(good, 0, 'd')))],
    ['a size that is not decimal', listOutput(listEntry(...withField(good, 1, '1.5')))],
    ['a negative size', listOutput(listEntry(...withField(good, 1, '-1')))],
    ['an empty size', listOutput(listEntry(...withField(good, 1, '')))],
    ['an mtime that is not an epoch', listOutput(listEntry(...withField(good, 2, 'abc')))],
    ['an mtime in exponent form', listOutput(listEntry(...withField(good, 2, '1e9')))],
    ['a ctime that is not an epoch', listOutput(listEntry(...withField(good, 3, 'x')))],
    ['an inode that is not decimal', listOutput(listEntry(...withField(good, 4, 'x')))],
    ['a mode that is not octal', listOutput(listEntry(...withField(good, 5, '8')))],
    ['an absolute path', listOutput(listEntry(...withField(good, 6, '/notes/a.md')))],
    ['a trailing separator', listOutput(listEntry(...withField(good, 6, 'notes/')))],
    ['an empty segment', listOutput(listEntry(...withField(good, 6, 'notes//a.md')))],
    ['a . segment', listOutput(listEntry(...withField(good, 6, 'notes/./a.md')))],
    ['a .. segment', listOutput(listEntry(...withField(good, 6, 'notes/../a.md')))],
    ['a bare mount directory', listOutput(listEntry(...withField(good, 6, 'notes')))],
    ['an unknown mount directory', listOutput(listEntry(...withField(good, 6, 'other/a.md')))],
    ['empty output', ''],
    ['output missing its final NUL', listOutput(listEntry(...good).slice(0, -1))],
    ['a field count that is not whole records', `\0${LIST_CLOCK}\0f\0`],
    ['a clock that is not an epoch', `\0abc\0${listEntry(...good)}`],
    ['output with no clock field', '\0'],
  ]
  for (const [name, output] of broken) {
    assert.throws(() => parseListOutput(output, dirs), InvalidPathError, name)
  }
})

test('list records report kernel-invalid names as invalid and never guess a path', () => {
  const dirs = new Map([['notes', 'notes']])
  const tooLong = `notes/${'a'.repeat(1100)}`
  const replacement = 'notes/bad\uFFFD.md'
  const result = parseListOutput(
    listOutput(
      listEntry('f', '1', '1700000000', '1700000000', '1', '644', tooLong),
      listEntry('f', '1', '1700000000', '1700000000', '2', '644', replacement),
    ),
    dirs,
  )

  assert.deepEqual(result.records, [])
  assert.deepEqual(result.invalid, [
    { mountKey: 'notes', raw: tooLong },
    { mountKey: 'notes', raw: replacement },
  ])
})

test('scan records map mirror paths back to mount keys and kernel paths', () => {
  const dirs = new Map([
    ['project%3Anotes', 'project:notes'],
    ['refs', 'refs'],
  ])
  const output = [
    record(sha('a'), 'project%3Anotes/a.md'),
    record(sha('b'), 'project%3Anotes/deep/nested file.md'),
    record(sha('c'), 'refs/x.md'),
  ].join('')

  assert.deepEqual(parseScanRecords(output, dirs), [
    { mountKey: 'project:notes', path: '/a.md', sha256: sha('a') },
    { mountKey: 'project:notes', path: '/deep/nested file.md', sha256: sha('b') },
    { mountKey: 'refs', path: '/x.md', sha256: sha('c') },
  ])
  assert.deepEqual(parseScanRecords('', dirs), [])
})

test('scan records survive hostile filenames that break naive parsers', () => {
  const dirs = new Map([['notes', 'notes']])
  const names = ['spaces  everywhere.md', 'line\nbreak.md', 'astral \u{1F600}.md', 'quote\'and"quote.md', '-dash.md']
  const output = names.map((name, index) => record(sha(String(index)), `notes/${name}`)).join('')

  assert.deepEqual(
    parseScanRecords(output, dirs).map(entry => entry.path),
    names.map(name => `/${name}`),
  )
})

test('scan records reject target-reported paths that escape their mount directory', () => {
  const dirs = new Map([['notes', 'notes']])

  for (const hostile of [
    'notes/../../etc/passwd',
    '../etc/passwd',
    '/etc/passwd',
    'notes/./a.md',
    'notes/',
    'notes',
    'other/a.md',
  ]) {
    assert.throws(() => parseScanRecords(record(sha('a'), hostile), dirs), InvalidPathError, hostile)
  }
})

test('scan records reject malformed sha256sum output instead of reporting an empty diff', () => {
  const dirs = new Map([['notes', 'notes']])

  assert.throws(() => parseScanRecords('not-a-record\0', dirs), InvalidPathError)
  assert.throws(() => parseScanRecords(`${'z'.repeat(64)}  notes/a.md\0`, dirs), InvalidPathError)
  assert.throws(() => parseScanRecords(`${sha('a')} notes/a.md\0`, dirs), InvalidPathError)
})

test('the upload command single-quotes the presigned URL and every signed header', () => {
  const url =
    'https://blobs.example/tuddo/t/abc?X-Amz-Signature=deadbeef&X-Amz-SignedHeaders=host;x-amz-checksum-sha256'
  const command = uploadCommand('/work', {
    path: '/work/project%3Anotes/big.bin',
    url,
    headers: { 'x-amz-checksum-sha256': 'qqlAJmTxpB9A67xSyZk+tmrrNmYClY/fqig7ceZNsSM=' },
  })

  // §7.4: the URL carries `&` and `;`, both of which end the command early
  // unquoted, and the checksum header carries `+` and `/`.
  assert.ok(command.includes(`'${url}'`))
  assert.ok(command.includes(`'x-amz-checksum-sha256: qqlAJmTxpB9A67xSyZk+tmrrNmYClY/fqig7ceZNsSM='`))
  assert.ok(command.includes(`--upload-file '/work/project%3Anotes/big.bin'`))
  assert.ok(command.startsWith('curl --silent --show-error --fail '))
  // curl must stream the file from disk; anything that reads it into the shell
  // defeats the whole point of not passing 2 GB through memory (§8.3).
  assert.ok(!command.includes('--data'))

  const unsigned = uploadCommand('/work', { path: '/work/notes/big.bin', url, headers: {} })
  assert.ok(!unsigned.includes('--header'))
})

test('the upload command refuses a file that does not resolve under the workspace root', () => {
  const url = 'https://blobs.example/o?sig=1&x=2'

  // A presigned PUT of /etc/passwd is the symlink-exfiltration hazard with a
  // network attached; the root guard runs before the exec line exists (§7.4).
  assert.throws(() => uploadCommand('/work', { path: '/etc/passwd', url, headers: {} }), InvalidPathError)
  assert.throws(() => uploadCommand('/work', { path: '../etc/passwd', url, headers: {} }), InvalidPathError)
})

test('listing and hashing execs agree with their parsers on a real tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'tuddofs-paths-'))
  try {
    const notes = join(root, 'notes')
    mkdirSync(join(notes, 'node_modules'), { recursive: true })
    writeFileSync(join(notes, 'a.md'), 'alpha')
    writeFileSync(join(notes, 'run.sh'), 'echo')
    chmodSync(join(notes, 'run.sh'), 0o755)
    symlinkSync('a.md', join(notes, 'link.md'))
    writeFileSync(join(notes, 'with space\nnewline.md'), 'nl')
    writeFileSync(join(notes, 'node_modules', 'x.js'), 'x')
    const mirrorDirs = new Map([['notes', 'notes']])

    const listing = parseListOutput(
      run(listCommand({ root, mirrorDirs: ['notes'], changedSince: 'all', ignore: DEFAULT_IGNORE })),
      mirrorDirs,
    )
    assert.equal(listing.owner, '')
    assert.deepEqual(listing.invalid, [])
    assert.deepEqual(listing.records.map(entry => [entry.path, entry.kind]).sort(), [
      ['/a.md', 'file'],
      ['/link.md', 'symlink'],
      ['/run.sh', 'file'],
      ['/with space\nnewline.md', 'file'],
    ])
    assert.equal(listing.records.find(entry => entry.path === '/run.sh')?.mode, 0o755)

    const hashed = parseScanRecords(
      run(hashCommand(root), pathListInput(root, ['notes/a.md', 'notes/missing.md', 'notes/with space\nnewline.md'])),
      mirrorDirs,
    )
    assert.deepEqual(
      hashed.map(entry => [entry.path, entry.sha256]),
      [
        ['/a.md', createHash('sha256').update('alpha').digest('hex')],
        ['/with space\nnewline.md', createHash('sha256').update('nl').digest('hex')],
      ],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cache pairs input lists sha256 and root-relative path NUL-separated and refuses a non-hex key', () => {
  const sha = 'a'.repeat(64)
  assert.equal(
    cachePairsInput('/work', [{ sha256: sha, relative: '/work/notes/a.md' }]).toString('utf8'),
    `${sha}\0notes/a.md\0`,
  )
  assert.throws(() => cachePairsInput('/work', [{ sha256: 'A'.repeat(64), relative: 'a.md' }]), InvalidPathError)
})

test('cache commands refuse a relative cache dir and create the store owner-only', () => {
  assert.throws(() => cacheRestoreCommand('/work', 'cache'), InvalidPathError)
  assert.throws(() => cacheStoreCommand('/work', 'cache'), InvalidPathError)
  assert.match(cacheStoreCommand('/work', '/var/cache/tuddofs'), /chmod 700 '\/var\/cache\/tuddofs'/u)
})

test('probe checks cp only when a cache is configured', () => {
  assert.doesNotMatch(probeCommand(), /cp --version/u)
  assert.match(probeCommand({ cache: true }), /cp --version/u)
})
