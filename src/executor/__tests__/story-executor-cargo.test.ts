import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import { StoryExecutor } from '../story-executor';

jest.mock('fs');
jest.mock('child_process');

const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
const mockReadFileSync = fs.readFileSync as jest.MockedFunction<typeof fs.readFileSync>;
const mockSpawnSync = child_process.spawnSync as jest.MockedFunction<typeof child_process.spawnSync>;

function makeExecutor(repoPath = '/repo'): StoryExecutor {
  return new StoryExecutor({
    apiKey: 'test-key',
    repoPath,
    targetBranch: 'main',
  });
}

// ---------------------------------------------------------------------------
// detectRepoType
// ---------------------------------------------------------------------------

describe('StoryExecutor.detectRepoType()', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns "other" when Cargo.toml does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    const executor = makeExecutor();
    expect(executor.detectRepoType('/repo')).toBe('other');
  });

  it('returns "other" when Cargo.toml exists but has no [workspace] section', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[package]\nname = "my-crate"\nversion = "0.1.0"' as any);
    const executor = makeExecutor();
    expect(executor.detectRepoType('/repo')).toBe('other');
  });

  it('returns "rust-workspace" when Cargo.toml has [workspace] section', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = ["crate-a", "crate-b"]' as any);
    const executor = makeExecutor();
    expect(executor.detectRepoType('/repo')).toBe('rust-workspace');
  });

  it('returns "other" when Cargo.toml read fails', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => { throw new Error('EACCES'); });
    const executor = makeExecutor();
    expect(executor.detectRepoType('/repo')).toBe('other');
  });

  it('returns "other" when [workspace] appears as part of a different key', () => {
    mockExistsSync.mockReturnValue(true);
    // e.g. [workspace.metadata] should NOT match
    mockReadFileSync.mockReturnValue('[package]\nname = "x"\n# [workspace] commented out' as any);
    const executor = makeExecutor();
    // The [workspace] pattern uses ^ anchor — commented lines don't start with [
    expect(executor.detectRepoType('/repo')).toBe('other');
  });
});

// ---------------------------------------------------------------------------
// CARGO_CHECK_ENABLED gate (via runCargoCheck — tested through execute flow
// indirectly; here we test the public detectRepoType + spawnSync integration)
// ---------------------------------------------------------------------------

describe('CARGO_CHECK_ENABLED gate', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.CARGO_CHECK_ENABLED;
    delete process.env.CARGO_HOME;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('does not invoke spawnSync when CARGO_CHECK_ENABLED is not set', () => {
    // detectRepoType returns rust-workspace
    mockExistsSync.mockImplementation((p: fs.PathLike) =>
      String(p).endsWith('Cargo.toml') ? true : false
    );
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);

    // Access private method via cast to test isolation
    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('does not invoke spawnSync when CARGO_CHECK_ENABLED=false', () => {
    process.env.CARGO_CHECK_ENABLED = 'false';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('does not invoke spawnSync when repo is not a rust-workspace', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    // No Cargo.toml
    mockExistsSync.mockReturnValue(false);

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('invokes cargo check with correct args when CARGO_CHECK_ENABLED=true and rust-workspace', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 1,
      output: [],
      signal: null,
      error: undefined,
    } as any);

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull(); // no errors
    expect(mockSpawnSync).toHaveBeenCalledWith(
      'cargo',
      ['check', '--workspace', '--message-format', 'short'],
      expect.objectContaining({
        cwd: '/repo',
        encoding: 'utf-8',
      })
    );
  });

  it('uses CARGO_HOME=/tmp/cargo-home by default', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    delete process.env.CARGO_HOME;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 1,
      output: [],
      signal: null,
      error: undefined,
    } as any);

    const executor = makeExecutor();
    (executor as any).runCargoCheck('/repo');

    const callArgs = mockSpawnSync.mock.calls[0];
    const opts = callArgs[2] as any;
    expect(opts.env.CARGO_HOME).toBe('/tmp/cargo-home');
  });

  it('respects existing CARGO_HOME env var', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    process.env.CARGO_HOME = '/custom/cargo-home';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: '',
      stderr: '',
      pid: 1,
      output: [],
      signal: null,
      error: undefined,
    } as any);

    const executor = makeExecutor();
    (executor as any).runCargoCheck('/repo');

    const callArgs = mockSpawnSync.mock.calls[0];
    const opts = callArgs[2] as any;
    expect(opts.env.CARGO_HOME).toBe('/custom/cargo-home');
  });

  it('returns compiler errors when cargo check exits non-zero', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'error[E0308]: mismatched types\n  --> src/main.rs:5:13',
      pid: 1,
      output: [],
      signal: null,
      error: undefined,
    } as any);

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBe('error[E0308]: mismatched types\n  --> src/main.rs:5:13');
  });

  it('gracefully skips and returns null when cargo binary not found', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockReturnValue({
      status: null,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
      error: new Error('spawnSync cargo ENOENT'),
    } as any);

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull();
  });

  it('gracefully skips and returns null when spawnSync throws', () => {
    process.env.CARGO_CHECK_ENABLED = 'true';
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[workspace]\nmembers = []' as any);
    mockSpawnSync.mockImplementation(() => { throw new Error('ENOENT'); });

    const executor = makeExecutor();
    const result = (executor as any).runCargoCheck('/repo');

    expect(result).toBeNull();
  });
});
