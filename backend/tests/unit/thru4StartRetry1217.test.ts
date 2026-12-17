import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ process: vi.fn(), shell: vi.fn((_command: string): string => '') }));
vi.mock('../../src/services/minecraft/serverProcessStatus.js', () => ({ shannonHomeProcessStatus: mocks.process }));
vi.mock('child_process', () => ({ exec: (text: string, callback: (error: any, result?: { stdout: string; stderr: string }) => void) => {
  try { callback(null, { stdout: mocks.shell(text), stderr: '' }); }
  catch (error) { callback(error); }
} }));
vi.mock('../../src/services/common/BaseClient.js', () => ({ BaseClient: class {} }));
vi.mock('../../src/config/env.js', () => ({ config: { minecraft: { serverBasePath: '/registered-worlds' } } }));
vi.mock('../../src/services/runtime/serviceCommandRegistry.js', () => ({ registerServiceCommandHandler: vi.fn() }));
vi.mock('../../src/services/web/webNotificationHub.js', () => ({ emitWebServiceStatus: vi.fn() }));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { MinecraftClient } from '../../src/services/minecraft/client.js';

const refusal = (code: string) => Object.assign(new Error(`Command failed: ./start.sh\n${code}`), { stderr: code });
beforeEach(() => { vi.clearAllMocks(); mocks.shell.mockReset(); mocks.process.mockResolvedValue('stopped'); });

describe('thru 4: a start request that expired is put again, once', () => {
  it('HOME_REQUEST_EXPIRED on the first try: the request is put again and the second try decides', async () => {
    let calls = 0;
    mocks.shell.mockImplementation(() => { if (++calls === 1) throw refusal('HOME_REQUEST_EXPIRED'); return ''; });
    expect(await new MinecraftClient('minecraft', true).startServer('shannon-home')).toMatchObject({ success: true });
    expect(calls).toBe(2);
  });
  it('twice expired: it stops after the second try and names the code', async () => {
    mocks.shell.mockImplementation(() => { throw refusal('HOME_REQUEST_EXPIRED'); });
    const result = await new MinecraftClient('minecraft', true).startServer('shannon-home');
    expect(result).toMatchObject({ success: false, code: 'HOME_REQUEST_EXPIRED' });
    expect(result.message).toContain('HOME_REQUEST_EXPIRED');
    expect(mocks.shell).toHaveBeenCalledTimes(2);
  });
  it.each(['HOME_NOT_STOPPED', 'HOME_READY_TIMEOUT', 'HOME_START_UNCONFIRMED'])('%s is not put again, and its code is kept', async code => {
    mocks.shell.mockImplementation(() => { throw refusal(code); });
    expect(await new MinecraftClient('minecraft', true).startServer('shannon-home')).toMatchObject({ success: false, code });
    expect(mocks.shell).toHaveBeenCalledTimes(1);
  });
  it('is not put again when the head command would lapse before a second try could finish', async () => {
    mocks.shell.mockImplementation(() => { throw refusal('HOME_REQUEST_EXPIRED'); });
    await new MinecraftClient('minecraft', true).startServer('shannon-home', { deadlineAt: Date.now() + 30_000 });
    expect(mocks.shell).toHaveBeenCalledTimes(1);
    mocks.shell.mockClear();
    await new MinecraftClient('minecraft', true).startServer('shannon-home', { deadlineAt: Date.now() + 100_000 });
    expect(mocks.shell).toHaveBeenCalledTimes(2);
  });
  it('is not put again when the state is no longer stopped', async () => {
    mocks.shell.mockImplementation(() => { mocks.process.mockResolvedValue('running'); throw refusal('HOME_REQUEST_EXPIRED'); });
    await new MinecraftClient('minecraft', true).startServer('shannon-home');
    expect(mocks.shell).toHaveBeenCalledTimes(1);
  });
});
