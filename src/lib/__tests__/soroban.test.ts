import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { simulateContractReadString } from '../soroban';

// Minimal ScVal helpers matching the shape returned by Soroban RPC.
const stringScVal = (value: string) => ({
  switch: () => 'scvString',
  str: () => ({ toString: () => value }),
});

const u32ScVal = (value: number) => ({
  switch: () => 'scvU32',
  u32: () => value,
});

const makeRpc = (overrides: Record<string, unknown> = {}) => ({
  simulateTransaction: vi.fn(),
  getNetwork: vi.fn(),
  ...overrides,
});

describe('simulateContractReadString', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns the string value for a string ScVal result', async () => {
    const rpc = makeRpc({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: stringScVal('hello-world') },
        error: undefined,
      }),
    });

    const result = await simulateContractReadString(rpc as any, {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      method: 'name',
      args: [],
    });

    expect(result).toBe('hello-world');
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('throws a typed error when the ScVal result is not a string', async () => {
    const rpc = makeRpc({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: u32ScVal(42) },
        error: undefined,
      }),
    });

    await expect(
      simulateContractReadString(rpc as any, {
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        method: 'totalSupply',
        args: [],
      }),
    ).rejects.toThrow(/non-string|unexpected/i);
  });

  it('throws a typed error when simulation returns an RPC error', async () => {
    const rpc = makeRpc({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: undefined,
        error: { code: -32600, message: 'simulation failed' },
      }),
    });

    await expect(
      simulateContractReadString(rpc as any, {
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        method: 'name',
        args: [],
      }),
    ).rejects.toThrow(/simulation failed/i);
  });

  it('throws a typed error when the RPC call times out', async () => {
    const rpc = makeRpc({
      simulateTransaction: vi
        .fn()
        .mockRejectedValue(new Error('Request timed out')),
    });

    await expect(
      simulateContractReadString(rpc as any, {
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        method: 'name',
        args: [],
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it('throws a typed error when the network passphrase does not match', async () => {
    const rpc = makeRpc({
      getNetwork: vi.fn().mockResolvedValue({
        passphrase: 'Wrong Network Passphrase',
      }),
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: stringScVal('hello-world') },
        error: undefined,
      }),
    });

    await expect(
      simulateContractReadString(rpc as any, {
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        method: 'name',
        args: [],
        expectedPassphrase: 'Test SDF Network ; September 2015',
      }),
    ).rejects.toThrow(/passphrase|network/i);
  });
});
