import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BeginWaitMs, ClaimMs, DesktopSessions, SessionHost, OpenSession, StopError, StatusWaitMs } from '../session/desktop-session.js'
import { readInstallCheck } from '../session/windows-host.js'
import type { TextLine } from '../services/windows/helper.js'

// A fake machine: the queue lines, the lock's holds (each held at once, or when the test says), its timers by length, and the text each next screenshot shows.
function fake(screens: string[][] = [], releaseFails = '') {
    const queue: string[] = [], held: string[] = [], released: string[] = [], shots: string[] = [], calledOff: string[] = [], closed: string[] = [], logged: string[] = []
    let state: OpenSession | null = null
    const timers = new Map<number, () => void>()
    let take: ((token: string) => void) | null = null, refuse: ((e: Error) => void) | null = null
    let holdsAtOnce = true
    const host: SessionHost = {
        now: () => new Date('2026-11-11T12:00:00Z'),
        installCheck: async () => ({}),
        lockBusy: async () => null,
        startHold: label => {
            held.push(label)
            const turn = new Promise<string>((resolve, reject) => { take = resolve; refuse = reject })
            if (holdsAtOnce) take!('tok123')
            return { token: Promise.resolve(holdsAtOnce ? 'tok123' : 'tok456'), held: turn }
        },
        callOff: async token => { calledOff.push(token); return { done: true, text: 'stopped its waiting holder, pid 4242' } },
        releaseLock: async t => { released.push(t); return releaseFails ? { released: false, text: releaseFails } : { released: true, text: `released ${t}` } },
        appendQueue: async t => { queue.push(t) },
        shoot: async (folder, name) => { shots.push(name); const lines: TextLine[] = (screens.shift() ?? ['File Edit Window']).map((t, i) => ({ x: 10, y: 20 * i, right: 90, bottom: 20 * i + 15, text: t })); return { path: `${folder}/${name}.png`, lines } },
        foreground: async () => "UnrealEditor 'NAMEC'",
        stopPattern: () => /\$\s?\d|\bBuy\b|Password|Sign in/i,
        closeOnStop: () => [{ process: 'Docker Desktop', title: 'Docker Desktop' }],
        windowsOf: async () => [],
        closeWindow: async h => { closed.push(h); return { closed: true, text: `closed ${h} by WM_CLOSE` } },
        folderFor: async (_d, agent) => `/shots/${agent}`,
        log: async (_folder, line) => { logged.push(line) },
        saveState: async s => { state = s },
        expireAfter: (ms, then) => { timers.set(ms, then); return () => { timers.delete(ms) } },
    }
    const settle = () => new Promise(done => setImmediate(done))
    return {
        host, queue, held, released, shots, calledOff, closed, logged, state: () => state,
        expire: (ms = 60_000) => [...timers].find(([length]) => length >= ms && ![ClaimMs, StatusWaitMs, BeginWaitMs].includes(length))?.[1](),
        timers: () => [...timers.keys()],
        fire: (ms: number) => timers.get(ms)?.(), timer: (ms: number) => timers.has(ms),
        queueBehind: (busy: string) => { holdsAtOnce = false; host.lockBusy = async () => busy },
        holdNow: async () => { take?.('tok456'); await settle(); await settle() },
        refuseHold: async (why: string) => { refuse?.(new Error(why)); await settle(); await settle() },
        settle,
    }
}

test('an acting tool outside a session is refused', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    await assert.rejects(s.act('x', 'click', '1,1', async () => 'clicked'), /click refused: no desktop session is open/)
})

test('a session writes its DESKTOP block, holds and frees the lock', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'add a Fab pack', 10)
    assert.equal(f.held[0], 'desktop builder4')
    assert.match(f.queue[0], /^\n\/\/ DESKTOP: builder4, started 2026-11-11T12:00:00Z: add a Fab pack\. Global\\NamecBuild is held/)
    assert.deepEqual(f.state(), o)
    assert.equal(await s.act(o.id, 'click', '5,5', async () => 'clicked 5,5'), 'clicked 5,5')
    assert.deepEqual(f.shots, ['00-begin', '01-click-before', '01-click'])
    await s.end(o.id)
    assert.deepEqual(f.released, ['tok123'])
    assert.match(f.queue[1], /^\/\/ DESKTOP: builder4 released Global\\NamecBuild at .*: 1 action\(s\); ended by end_session\.$/)
    assert.equal(f.state(), null)
    await assert.rejects(s.act(o.id, 'click', '5,5', async () => 'x'), /no desktop session is open/)
})

test('a second session is refused while one is open, and another id cannot act in it', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'one', 5)
    await assert.rejects(s.begin('artist', 'two', 5), /a session is open: builder4/)
    await assert.rejects(s.act('other', 'click', '1,1', async () => 'x'), /session other is not the open one/)
    await s.end(o.id)
})

test('a stale install starts no session and names what is stale', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    let asked = false
    f.host.lockBusy = async () => { asked = true; return null }
    f.host.installCheck = async () => readInstallCheck({ code: 3, out: 'stale: shots C:\\old -> C:\\new\nunknown: app (offline)\nstale: registered.app aaa -> bbb' })
    await assert.rejects(s.begin('builder4', 'x', 5), { message: 'desktop control is stale against main: shots C:\\old -> C:\\new; registered.app aaa -> bbb; the check task re-registers it within 30 min, or run register-desktop-mcp.ps1' })
    assert.deepEqual([asked, f.held, f.queue, f.state(), s.current()], [false, [], [], null, null])
})

test('a current install starts the session with nothing said about it', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    f.host.installCheck = async () => readInstallCheck({ code: 0, out: 'unknown: app (offline)\ncurrent' })
    const o = await s.begin('builder4', 'x', 5)
    assert.equal(o.phase, 'held')
    assert.ok(!f.logged.some(l => /install check/.test(l)))
    await s.end(o.id)
})

test('a check that times out or fails still starts the session, and its log says so', async () => {
    for (const [answer, said] of [
        [{ code: -1, out: '', timedOut: { afterMs: 30_000, capture: '' } }, '-Check timed out after 30 s'],
        [{ code: 1, out: 'no such file' }, '-Check exited 1: no such file'],
    ] as const) {
        const f = fake(); const s = new DesktopSessions(f.host)
        f.host.installCheck = async () => readInstallCheck(answer)
        const o = await s.begin('builder4', 'x', 5)
        assert.equal(o.phase, 'held')
        assert.equal(f.logged[0], `2026-11-11T12:00:00Z builder4 install check gave no answer: ${said}`)
        await s.end(o.id)
    }
})

test('two begins at once open one session', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    const both = await Promise.allSettled([s.begin('builder4', 'one', 5), s.begin('artist', 'two', 5)])
    assert.deepEqual(both.map(r => r.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(f.held.length, 1)
})

test('a price on screen before an action ends the session with STOP and nothing is pressed', async () => {
    const f = fake([['Fab'], ['Gamma Studio', 'Buy now  $ 19.99']]); const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'dry run', 5)
    let pressed = false
    await assert.rejects(s.act(o.id, 'click', '1,1', async () => { pressed = true; return 'x' }),
        (e: any) => e instanceof StopError && /^STOP: UnrealEditor 'NAMEC': it shows "Buy now {2}\$ 19\.99"/.test(e.message))
    assert.equal(pressed, false)
    assert.deepEqual(f.released, ['tok123'])
    assert.match(f.queue.at(-1)!, /ended by STOP: /)
    assert.equal(s.current(), null)
})

test('a sign-in screen after an action ends the session', async () => {
    const f = fake([['Fab'], ['Fab'], ['Sign in to continue']]); const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    await assert.rejects(s.act(o.id, 'click', '1,1', async () => 'clicked'), /STOP: .*Sign in to continue/)
    assert.equal(s.current(), null)
})

test('the session ends itself when its minutes run out', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    await s.begin('builder4', 'x', 1)
    f.expire()
    await new Promise(r => setImmediate(r))
    assert.equal(s.current(), null)
    assert.match(f.queue.at(-1)!, /ended by its 1 min ran out\./)
})

test('a session left open by a stopped server is closed at start', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    const left = { id: 'abc', agent: 'artist', what: 'x', started: '', deadline: '', token: 'old', folder: '/f', actions: 3 } as OpenSession
    assert.match((await s.recover(left))!, /ended \(the server restarting\)/)
    assert.deepEqual(f.released, ['old'])
    assert.match(f.queue[0], /^\/\/ DESKTOP: artist released .*: 3 action\(s\); ended by the server restarting\.$/)
})

test('a session the stopped server left queued has its waiting hold called off at start', async () => {
    const f = fake(); const s = new DesktopSessions(f.host)
    const left: OpenSession = { id: 'q1', agent: 'artist', what: 'x', started: '', deadline: '', token: 'old7', folder: '/f', actions: 0, phase: 'queued', minutes: 5 }
    assert.match((await s.recover(left))!, /called off \(the server restarting\)/)
    assert.deepEqual([f.calledOff, f.released], [['old7'], []])
    assert.match(f.queue[0], /^\/\/ DESKTOP: artist called off at .* before it held Global\\NamecBuild: stopped its waiting holder, pid 4242; ended by the server restarting\.$/)
})

test('a hold that cannot be called off is written as NOT called off, with its token', async () => {
    const f = fake(); f.queueBehind('held by: a run, 1 waiting')
    f.host.callOff = async () => ({ done: false, text: 'FAILED: Access is denied' })
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    await s.end(o.id)
    assert.match(f.queue.at(-1)!, /^\/\/ DESKTOP: builder4 ended at .* but its hold was NOT called off: FAILED: Access is denied\. .* -Release -Token tok456; ended by end_session\.$/)
})

test('a lock that is not held starts no session and says so in the block', async () => {
    const f = fake(); f.host.startHold = () => ({ token: Promise.resolve('t1'), held: Promise.reject(new Error('Global\\NamecBuild not held (exit 1)')) })
    const s = new DesktopSessions(f.host)
    await assert.rejects(s.begin('builder4', 'x', 5), /not held/)
    assert.match(f.queue[0], /^\/\/ DESKTOP: builder4 not started: /)
    assert.equal(s.current(), null)
})

test('on a busy lock begin answers queued at once; session_status waits for its turn; its minutes start when it holds', async () => {
    const f = fake(); f.queueBehind('held by: ui-captures refpc-68a5615c, pid 30420, 2 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'add a Fab pack', 10)
    assert.deepEqual([o.phase, o.deadline, f.held], ['queued', '', ['desktop builder4']])
    assert.match(f.queue[0], /^\n\/\/ DESKTOP: builder4, queued at 2026-11-11T12:00:00Z: add a Fab pack\. Global\\NamecBuild is held by: ui-captures .*, 2 waiting; the session takes its turn, then holds it at most 10 min\./)
    await assert.rejects(s.act(o.id, 'click', '1,1', async () => 'x'), /click refused: session .* is queued for Global\\NamecBuild/)
    await assert.rejects(s.begin('artist', 'two', 5), /a session is open: builder4, 'add a Fab pack', queued for the lock/)
    const waiting = s.status(o.id)
    await f.settle()
    assert.equal(f.timer(StatusWaitMs), true)
    await f.holdNow()
    assert.match(await waiting, /^session .* open for builder4: holds Global\\NamecBuild until 2026-11-11T12:10:00Z/)
    assert.match(f.queue[1], /^\/\/ DESKTOP: builder4 holds Global\\NamecBuild from 2026-11-11T12:00:00Z, at most 10 min: no PIE/)
    assert.deepEqual([o.phase, o.token, f.timer(ClaimMs), f.timer(StatusWaitMs)], ['held', 'tok456', false, false])
    assert.equal(await s.act(o.id, 'click', '5,5', async () => 'clicked 5,5'), 'clicked 5,5')
    await s.end(o.id)
    assert.deepEqual(f.released, ['tok456'])
})

test('session_status answers queued when its wait runs out before the turn comes', async () => {
    const f = fake(); f.queueBehind('held by: a run, 3 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    const waiting = s.status(o.id)
    await f.settle()
    f.fire(StatusWaitMs)
    assert.match(await waiting, /^session .* queued: Global\\NamecBuild is held by: a run, 3 waiting; call session_status again$/)
})

test('a session that held but was never claimed gives the lock back after the claim window', async () => {
    const f = fake(); f.queueBehind('held by: a run, 0 waiting')
    const s = new DesktopSessions(f.host)
    await s.begin('builder4', 'x', 30)
    await f.holdNow()
    assert.equal(f.timer(ClaimMs), true)
    f.fire(ClaimMs)
    await f.settle()
    assert.equal(s.current(), null)
    assert.deepEqual(f.released, ['tok456'])
    assert.match(f.queue.at(-1)!, /^\/\/ DESKTOP: builder4 released Global\\NamecBuild at .*: 0 action\(s\); ended by its caller did not claim it within 90 s of holding\.$/)
})

test('end_session on a queued session calls its hold off, and a turn that comes after takes nothing', async () => {
    const f = fake(); f.queueBehind('held by: a run, 1 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    assert.match(await s.end(o.id), /called off \(end_session\) before it held the lock/)
    assert.deepEqual([f.calledOff, f.released], [['tok456'], []])
    assert.match(f.queue.at(-1)!, /^\/\/ DESKTOP: builder4 called off at .* before it held Global\\NamecBuild: stopped its waiting holder, pid 4242; ended by end_session\.$/)
    await f.holdNow()
    assert.deepEqual([s.current(), f.queue.length], [null, 2])
})

test('a queued hold that fails ends the session and says so in the block', async () => {
    const f = fake(); f.queueBehind('held by: a run, 1 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    await f.refuseHold('Global\\NamecBuild not held (exit 1): engine install is mid-update')
    assert.equal(s.current(), null)
    assert.match(f.queue.at(-1)!, /^\/\/ DESKTOP: builder4 not started: .*mid-update$/)
    assert.match(await s.status(o.id).catch(e => e.message), /is not open or queued/)
})

test('claiming by session_status holds: the claim window is gone however slow the writes after holding are', async () => {
    const f = fake(); f.queueBehind('held by: a run, 0 waiting')
    const writes: (() => void)[] = []
    const write = () => writes.splice(0).forEach(done => done())
    f.host.appendQueue = t => { f.queue.push(t); return f.queue.length > 1 ? new Promise<void>(done => { writes.push(done) }) : Promise.resolve() }
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    const waiting = s.status(o.id)
    await f.settle()
    await f.holdNow()
    for (let i = 0; i < 6; i++) { write(); await f.settle() }
    assert.match(await waiting, /open for builder4/)
    assert.deepEqual([f.timer(ClaimMs), s.current()?.id], [false, o.id])
})

test('an action claims a held session', async () => {
    const f = fake(); f.queueBehind('held by: a run, 0 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    await f.holdNow()
    await s.act(o.id, 'click', '1,1', async () => 'clicked')
    assert.equal(f.timer(ClaimMs), false)
})

test('end_session while the hold arrives leaves no timer behind', async () => {
    const f = fake(); f.queueBehind('held by: a run, 0 waiting')
    const writes: (() => void)[] = []
    const write = () => writes.splice(0).forEach(done => done())
    f.host.appendQueue = t => { f.queue.push(t); return f.queue.length > 1 ? new Promise<void>(done => { writes.push(done) }) : Promise.resolve() }
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    await f.holdNow()
    const ended = s.end(o.id)
    for (let i = 0; i < 6; i++) { write(); await f.settle() }
    await ended
    await f.settle(); await f.settle()
    assert.deepEqual([f.timers(), f.state(), f.released], [[], null, ['tok456']])
})

test('a lock taken between the look and the hold answers queued after the begin wait, with the claim window', async () => {
    const f = fake(); f.queueBehind('held by: ci run 99, 0 waiting')
    f.host.lockBusy = (() => { let looks = 0; return async () => (looks++ ? 'held by: ci run 99, 0 waiting' : null) })()
    const s = new DesktopSessions(f.host)
    const begun = s.begin('builder4', 'x', 5)
    while (!f.timer(BeginWaitMs)) await f.settle()
    f.fire(BeginWaitMs)
    const o = await begun
    assert.equal(o.phase, 'queued')
    assert.match(f.queue[0], /queued at .* Global\\NamecBuild is held by: ci run 99/)
    await f.holdNow()
    assert.equal(f.timer(ClaimMs), true)
})

test('session_status after a STOP on the first look says it was stopped', async () => {
    const f = fake([['Buy now $ 19.99']]); f.queueBehind('held by: a run, 0 waiting')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    const waiting = s.status(o.id)
    await f.settle()
    await f.holdNow()
    await f.settle()
    assert.match(await waiting, /ended: STOP: /)
})

test('a release the lock script refuses is written as NOT released, with the token and when the hold ends', async () => {
    const f = fake([], "The argument 'namec-build-lock.ps1' to the -File parameter does not exist"); const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'a release that fails', 45)
    await s.end(o.id)
    assert.deepEqual(f.released, ['tok123'])
    assert.doesNotMatch(f.queue[1], /released Global/)
    assert.match(f.queue[1], /^\/\/ DESKTOP: builder4 ended at 2026-11-11T12:00:00Z but did NOT release Global\\NamecBuild: The argument .* does not exist\. The hold ends by itself at 2026-11-11T12:45:00Z, or by namec-build-lock\.ps1 -Release -Token tok123\. 0 action\(s\); ended by end_session\.$/)
})

// Docker Desktop's window as refpc showed it on 2026-11-16: its header's Sign in button is the hit (lines lie at x 10-90, y 20i to 20i+15).
const docker = (b = 100) => [{ handle: '198658', l: 0, t: 0, r: 100, b, title: 'Containers - Docker Desktop' }]

test('a sign-in inside the close-on-stop window is closed by WM_CLOSE and the session goes on', async () => {
    const f = fake([['Containers', 'Sign in'], ['File Edit Window']]); f.host.windowsOf = async r => (assert.equal(r.process, 'Docker Desktop'), docker())
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    assert.deepEqual([f.closed, f.shots, s.current()?.id], [['198658'], ['00-begin', '00-begin-closed'], o.id])
    assert.equal(await s.act(o.id, 'click', '5,5', async () => 'clicked 5,5'), 'clicked 5,5')
    assert.deepEqual([o.actions, f.closed.length], [1, 1])
    await s.end(o.id)
})

test('a sign-in in a window not listed still stops, and nothing is closed', async () => {
    const f = fake([['Sign in to continue']]); const s = new DesktopSessions(f.host)
    await assert.rejects(s.begin('builder4', 'x', 5), StopError)
    assert.deepEqual([f.closed, s.current()], [[], null])
    assert.match(f.queue.at(-1)!, /ended by STOP: .*Sign in to continue/)
})

test('a Docker sign-in with a Buy outside its window stops, and the window is left open', async () => {
    const f = fake([['Sign in', 'Buy now']]); f.host.windowsOf = async () => docker(18)
    const s = new DesktopSessions(f.host)
    await assert.rejects(s.begin('builder4', 'x', 5), StopError)
    assert.deepEqual([f.closed, s.current()], [[], null])
    assert.match(f.queue.at(-1)!, /ended by STOP: .*it shows "Sign in"/)
})

test('a close-on-stop window that will not close stops, saying so', async () => {
    const f = fake([['Sign in']]); f.host.windowsOf = async () => docker()
    f.host.closeWindow = async h => { f.closed.push(h); return { closed: false, text: `not closed: ${h} still visible 5 s after WM_CLOSE` } }
    const s = new DesktopSessions(f.host)
    await assert.rejects(s.begin('builder4', 'x', 5), StopError)
    assert.deepEqual([f.closed, f.shots, s.current()], [['198658'], ['00-begin'], null])
    assert.match(f.queue.at(-1)!, /STOP: .*"Sign in".*; Docker Desktop 'Containers - Docker Desktop' would not close: not closed: 198658 still visible/)
})

test('a match still on screen after the close stops, and the window is closed once', async () => {
    const f = fake([['Fab'], ['Sign in'], ['Sign in']]); f.host.windowsOf = async () => docker()
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    let pressed = false
    await assert.rejects(s.act(o.id, 'click', '1,1', async () => { pressed = true; return 'x' }), /STOP: .*\(\/shots\/builder4\/01-click-before-closed\.png\); after closing Docker Desktop/)
    assert.deepEqual([pressed, f.closed], [false, ['198658']])
})

test('a check made while another closes the window waits for it, and sees the screen after the close', async () => {
    const f = fake(); let shown = false
    f.host.windowsOf = async () => shown ? docker() : []
    f.host.closeWindow = async h => { f.closed.push(h); shown = false; return { closed: true, text: `closed ${h} by WM_CLOSE` } }
    f.host.shoot = async (folder, name) => {
        f.shots.push(name); const text = shown ? 'Sign in' : 'File Edit Window'
        await new Promise(r => setImmediate(r))
        return { path: `${folder}/${name}.png`, lines: [{ x: 10, y: 0, right: 90, bottom: 15, text }] }
    }
    const s = new DesktopSessions(f.host)
    const o = await s.begin('builder4', 'x', 5)
    shown = true
    await Promise.all([s.check('01-look-1-check'), s.check('01-look-2-check')])
    assert.deepEqual([f.closed, f.shots, s.current()?.id], [['198658'], ['00-begin', '01-look-1-check', '01-look-1-check-closed', '01-look-2-check'], o.id])
    await s.end(o.id)
})

test('close-on-stop.txt reads one window a line, and a missing file lists none', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
    const { loadCloseOnStop } = await import('../session/stop-words.js')
    const dir = mkdtempSync(join(tmpdir(), 'close-'))
    writeFileSync(join(dir, 'a.txt'), '# a comment\r\nDocker Desktop|Docker Desktop\r\n')
    assert.deepEqual(loadCloseOnStop(join(dir, 'a.txt')), [{ process: 'Docker Desktop', title: 'Docker Desktop' }])
    assert.deepEqual(loadCloseOnStop(join(dir, 'none.txt')), [])
    writeFileSync(join(dir, 'b.txt'), 'Docker Desktop\n')
    assert.throws(() => loadCloseOnStop(join(dir, 'b.txt')), /is not '<process>\|<title text>'/)
})

test('a -Status that timed out is an unknown lock: begin answers queued at once and its hold decides the turn (1122-2)', async () => {
    const f = fake(); f.queueBehind('unknown: namec-build-lock -Status timed out after 30 s (capture C:\\hangs\\20261122T080000Z-4242)')
    const s = new DesktopSessions(f.host)
    const o = await s.begin('tools-builder', 'x', 5)
    assert.deepEqual([o.phase, f.held], ['queued', ['desktop tools-builder']])
    assert.match(f.queue[0], /Global\\NamecBuild is unknown: namec-build-lock -Status timed out after 30 s \(capture C:\\hangs\\20261122T080000Z-4242\); the session takes its turn/)
    await f.holdNow()
    assert.equal(o.phase, 'held')
    await s.end(o.id)
    assert.deepEqual(f.released, ['tok456'])
})
