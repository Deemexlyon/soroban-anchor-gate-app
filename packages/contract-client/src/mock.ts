/**
 * In-memory mock of the Soroban Anchor Gate escrow contract (#107).
 *
 * `MockEscrowClient` mirrors the contract's public operations so frontend and
 * integration tests can exercise create, release, refund, dispute, hashlock,
 * stream and stake flows without a live RPC connection. State transitions are
 * validated with the same invariants the real contract enforces (positive
 * amounts, whitelisted tokens, monotonic escrow IDs, funded-only release and
 * unlocked-only refund).
 *
 * @packageDocumentation
 */

import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import {
  computeHashlockDigest,
  parseHashlockBytes,
  verifyPreimageMatchesHashlock,
} from "./crypto";
import type {
  DisbursementCommitment,
  Escrow,
  EscrowEntry,
  EscrowInitParamsInput,
  EscrowStream,
} from "./encoding";
import type {
  AcceptSettlementByParams,
  ClientConfig,
  CreateStreamParams,
  EscrowContractState,
  EscrowCreateParams,
  EscrowRecordView,
  ProposeSettlementByParams,
  ReleaseWithPreimageParams,
  ReleaseToAnchorParams,
  ResolveDisputeParams,
  SetHashlockParams,
  SetTokenWhitelistParams,
  TerminateStreamParams,
} from "./index";

const BPS_DENOMINATOR = 10_000;
const FUNDED = "Funded" as EscrowContractState;
const DISBURSED = "Disbursed" as EscrowContractState;
const REFUNDED = "Refunded" as EscrowContractState;
const DISPUTED = "Disputed" as EscrowContractState;

/** Error thrown by the mock, carrying the contract error name for assertions. */
export class MockEscrowError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "MockEscrowError";
  }
}

/** A stored escrow record with its identifier and block-like ledger sequence. */
export interface MockEscrowRecord extends EscrowRecordView {
  escrowId: bigint;
  lastLedgerSequence: number;
  hashlockHex?: string;
  settlementProposal?: { proposer: string; payerBps: number };
}

/** Options for constructing a {@link MockEscrowClient}. */
export interface MockEscrowClientOptions {
  /** Admin address; generated-style placeholder by default. */
  admin?: string;
  /** Treasury address. */
  treasury?: string;
  /** Protocol fee in basis points (0..1000). Defaults to 0. */
  feeBps?: number;
  /** Initial ledger time in seconds. Defaults to 1_700_000_000n. */
  now?: bigint;
  /** Tokens allowed for escrow creation. Defaults to rejecting none. */
  whitelistedTokens?: string[];
}

/** Deterministic accounts and records for UI development and tests. */
export const MOCK_ESCROW_FIXTURES = {
  accounts: {
    contractId: "CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT",
    admin: "GCHIAK3LLDWJ5N4Z4TH6GHCH2LQX5SUL2WEU42I324CFXGDUWXMNNSDZ",
    treasury: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    payer: "GABFQIK63R2NETJM7T673EAMZN4RJLLGP3OFUEJU5SZVTGWUKULZJNL6",
    beneficiary: "GAC6AIE7NVRD5FKLZZXLFNBZKCF4E5PETYC2O2MNHDP2CL5Z2C4KZUBW",
    anchor: "GCPCLN3KACIKLP4WTH7R4P3FPO4LFM2XUZG3WH43YXOUFBTBK2ZCRJIC",
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  },
  profileHashHex:
    "2c7a4f4c1e6e8f0b2e4d6c8a0b1d2e3f405162738495a6b7c8d9e0f102132435",
  createParams: {
    payer: "GABFQIK63R2NETJM7T673EAMZN4RJLLGP3OFUEJU5SZVTGWUKULZJNL6",
    beneficiary: "GAC6AIE7NVRD5FKLZZXLFNBZKCF4E5PETYC2O2MNHDP2CL5Z2C4KZUBW",
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    amount: 25_000_000n,
    profileHashHex:
      "2c7a4f4c1e6e8f0b2e4d6c8a0b1d2e3f405162738495a6b7c8d9e0f102132435",
    lockDurationSeconds: 86_400n,
  } satisfies EscrowCreateParams,
} as const;

/** Ready-to-render escrow records matching {@link EscrowRecordView}. */
export const MOCK_ESCROW_RECORDS: readonly EscrowRecordView[] = [
  {
    payer: MOCK_ESCROW_FIXTURES.accounts.payer,
    beneficiary: MOCK_ESCROW_FIXTURES.accounts.beneficiary,
    token: MOCK_ESCROW_FIXTURES.accounts.token,
    amount: 25_000_000n,
    profileHashHex: MOCK_ESCROW_FIXTURES.profileHashHex,
    status: FUNDED,
    unlockTimestamp: 1_700_086_400n,
  },
  {
    payer: MOCK_ESCROW_FIXTURES.accounts.payer,
    beneficiary: MOCK_ESCROW_FIXTURES.accounts.beneficiary,
    token: MOCK_ESCROW_FIXTURES.accounts.token,
    amount: 10_000_000n,
    profileHashHex: MOCK_ESCROW_FIXTURES.profileHashHex,
    status: DISBURSED,
    unlockTimestamp: 1_700_050_000n,
  },
];

/** Factory returning a fresh copy of the fixture escrow list for tests. */
export function createMockEscrowFixtures(): EscrowRecordView[] {
  return MOCK_ESCROW_RECORDS.map((record) => ({ ...record }));
}

function isValidAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  );
}

function assertAddress(value: string, field: string): void {
  if (!isValidAddress(value)) {
    throw new MockEscrowError("invalid_address", `Invalid ${field} address: ${String(value)}`);
  }
}

function assertHex32(value: string, field: string): void {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new MockEscrowError("invalid_hash", `${field} must be exactly 32 bytes (64 hex characters)`);
  }
}

function assertPositive(value: bigint, field: string): void {
  if (typeof value !== "bigint" || value <= 0n) {
    throw new MockEscrowError("invalid_amount", `${field} must be greater than zero`);
  }
}

/**
 * In-memory implementation of the escrow contract's client-facing operations.
 *
 * Every call returns synchronously (no network or signing), validates inputs
 * using the same rules as {@link EscrowGateClient}, and mutates only local
 * state. Use {@link MockEscrowClient.snapshot} to inspect state or
 * {@link MockEscrowClient.clone} to branch a test scenario.
 */
export class MockEscrowClient {
  public readonly config: ClientConfig;
  public admin: string;
  public treasury: string;
  public feeBps: number;
  public now: bigint;
  public counter = 0n;
  public readonly whitelistedTokens = new Set<string>();
  private readonly escrows = new Map<bigint, MockEscrowRecord>();
  private readonly streams = new Map<bigint, EscrowStream & { streamId: bigint }>();
  private streamCounter = 0n;
  private readonly stakes = new Map<string, { token: string; amount: bigint; stakedAt: bigint }>();

  constructor(options: MockEscrowClientOptions = {}) {
    this.admin = options.admin ?? MOCK_ESCROW_FIXTURES.accounts.admin;
    this.treasury = options.treasury ?? MOCK_ESCROW_FIXTURES.accounts.treasury;
    this.feeBps = options.feeBps ?? 0;
    if (!Number.isInteger(this.feeBps) || this.feeBps < 0 || this.feeBps > 1000) {
      throw new MockEscrowError("invalid_bps", "feeBps must be an integer between 0 and 1000");
    }
    assertAddress(this.admin, "admin");
    assertAddress(this.treasury, "treasury");
    this.now = options.now ?? 1_700_000_000n;
    this.config = {
      contractId: MOCK_ESCROW_FIXTURES.accounts.contractId,
      rpcUrl: "http://mock-rpc.local",
      networkPassphrase: "Test SDF Network ; September 2015",
    };
    for (const token of options.whitelistedTokens ?? [MOCK_ESCROW_FIXTURES.accounts.token]) {
      assertAddress(token, "token");
      this.whitelistedTokens.add(token);
    }
  }

  /** Advances the mock ledger clock by `seconds`. */
  advanceTime(seconds: bigint): void {
    if (seconds < 0n) throw new MockEscrowError("invalid_time", "seconds cannot be negative");
    this.now += seconds;
  }

  /** Creates a deterministic deep-enough copy sharing no mutable maps. */
  clone(): MockEscrowClient {
    const copy = new MockEscrowClient({
      admin: this.admin,
      treasury: this.treasury,
      feeBps: this.feeBps,
      now: this.now,
      whitelistedTokens: [...this.whitelistedTokens],
    });
    copy.counter = this.counter;
    for (const [id, record] of this.escrows) copy.escrows.set(id, { ...record });
    for (const [id, stream] of this.streams) copy.streams.set(id, { ...stream });
    for (const [key, stake] of this.stakes) copy.stakes.set(key, { ...stake });
    copy.streamCounter = this.streamCounter;
    return copy;
  }

  /** Serializable summary of the in-memory state for assertions/debugging. */
  snapshot(): {
    counter: bigint;
    feeBps: number;
    admin: string;
    treasury: string;
    escrows: MockEscrowRecord[];
    streams: (EscrowStream & { streamId: bigint })[];
    whitelistedTokens: string[];
  } {
    return {
      counter: this.counter,
      feeBps: this.feeBps,
      admin: this.admin,
      treasury: this.treasury,
      escrows: [...this.escrows.values()].map((record) => ({ ...record })),
      streams: [...this.streams.values()].map((stream) => ({ ...stream })),
      whitelistedTokens: [...this.whitelistedTokens],
    };
  }

  setTokenWhitelist(params: SetTokenWhitelistParams): void {
    assertAddress(params.caller, "caller");
    assertAddress(params.token, "token");
    if (params.caller !== this.admin) {
      throw new MockEscrowError("unauthorized", "Only the admin can update token whitelists");
    }
    if (params.whitelisted) this.whitelistedTokens.add(params.token);
    else this.whitelistedTokens.delete(params.token);
  }

  isTokenWhitelisted(token: string): boolean {
    assertAddress(token, "token");
    return this.whitelistedTokens.has(token);
  }

  createEscrow(params: EscrowCreateParams): bigint {
    assertAddress(params.payer, "payer");
    assertAddress(params.beneficiary, "beneficiary");
    assertAddress(params.token, "token");
    assertPositive(params.amount, "amount");
    assertHex32(params.profileHashHex, "profileHashHex");
    if (typeof params.lockDurationSeconds !== "bigint" || params.lockDurationSeconds <= 0n) {
      throw new MockEscrowError("invalid_duration", "Lock duration must be greater than zero");
    }
    if (!this.whitelistedTokens.has(params.token)) {
      throw new MockEscrowError("token_not_whitelisted", "Token is not whitelisted");
    }
    this.counter += 1n;
    const escrowId = this.counter;
    this.escrows.set(escrowId, {
      escrowId,
      payer: params.payer,
      beneficiary: params.beneficiary,
      token: params.token,
      amount: params.amount,
      profileHashHex: params.profileHashHex,
      status: FUNDED,
      unlockTimestamp: this.now + params.lockDurationSeconds,
      lastLedgerSequence: Number(escrowId),
    });
    return escrowId;
  }

  createEscrowWithParams(params: EscrowInitParamsInput): bigint {
    if (params.cancellationPenaltyBps < 0 || params.cancellationPenaltyBps > BPS_DENOMINATOR || !Number.isInteger(params.cancellationPenaltyBps)) {
      throw new MockEscrowError("invalid_bps", "cancellationPenaltyBps must be an integer between 0 and 10000");
    }
    if (params.hashlockHex !== undefined) assertHex32(params.hashlockHex, "hashlockHex");
    if (params.referrer !== undefined) assertAddress(params.referrer, "referrer");
    if (params.secondaryBeneficiary !== undefined) assertAddress(params.secondaryBeneficiary, "secondaryBeneficiary");
    const escrowId = this.createEscrow({
      payer: params.payer,
      beneficiary: params.beneficiary,
      token: params.token,
      amount: params.amount,
      profileHashHex: params.profileHashHex,
      lockDurationSeconds: params.lockDuration,
    });
    if (params.hashlockHex !== undefined) {
      const record = this.escrows.get(escrowId)!;
      record.hashlockHex = params.hashlockHex;
    }
    return escrowId;
  }

  releaseToAnchor(params: ReleaseToAnchorParams): void {
    const record = this.requireEscrow(params.escrowId);
    assertAddress(params.caller, "caller");
    assertAddress(params.anchorDisbursementAddress, "anchorDisbursementAddress");
    if (params.caller !== record.payer && params.caller !== this.admin) {
      throw new MockEscrowError("unauthorized", "Only the payer or admin can release");
    }
    if (record.status !== "Funded") {
      throw new MockEscrowError("invalid_status", `Escrow is ${record.status}, expected Funded`);
    }
    record.status = DISBURSED;
    record.lastLedgerSequence += 1;
  }

  refund(escrowId: bigint): void {
    const record = this.requireEscrow(escrowId);
    if (record.status !== "Funded") {
      throw new MockEscrowError("invalid_status", `Escrow is ${record.status}, expected Funded`);
    }
    if (this.now < record.unlockTimestamp) {
      throw new MockEscrowError("unlock_time_not_reached", "Unlock time has not been reached");
    }
    record.status = REFUNDED;
    record.lastLedgerSequence += 1;
  }

  resolveDispute(params: ResolveDisputeParams): void {
    assertAddress(params.caller, "caller");
    if (params.caller !== this.admin) {
      throw new MockEscrowError("unauthorized", "Only the admin can resolve disputes");
    }
    if (params.payerBps < 0 || params.beneficiaryBps < 0 || params.payerBps + params.beneficiaryBps !== BPS_DENOMINATOR) {
      throw new MockEscrowError("invalid_dispute_split", "Dispute split basis points must sum to exactly 10,000");
    }
    const record = this.requireEscrow(params.escrowId);
    if (record.status !== "Funded" && record.status !== "Disputed") {
      throw new MockEscrowError("invalid_status", `Escrow is ${record.status}, expected Funded or Disputed`);
    }
    record.status = DISPUTED;
    record.lastLedgerSequence += 1;
  }

  proposeSettlementBy(params: ProposeSettlementByParams): void {
    assertAddress(params.caller, "caller");
    if (params.payerBps < 0 || params.payerBps > BPS_DENOMINATOR || !Number.isInteger(params.payerBps)) {
      throw new MockEscrowError("invalid_bps", "payerBps must be an integer between 0 and 10000");
    }
    const record = this.requireEscrow(params.escrowId);
    if (record.status !== "Funded") {
      throw new MockEscrowError("invalid_status", "Settlement requires a Funded escrow");
    }
    if (params.caller !== record.payer && params.caller !== record.beneficiary) {
      throw new MockEscrowError("unauthorized", "Only the payer or beneficiary can propose settlement");
    }
    record.settlementProposal = { proposer: params.caller, payerBps: params.payerBps };
  }

  acceptSettlementBy(params: AcceptSettlementByParams): void {
    assertAddress(params.caller, "caller");
    const record = this.requireEscrow(params.escrowId);
    const proposal = record.settlementProposal;
    if (!proposal) throw new MockEscrowError("proposal_not_found", "No settlement proposal exists");
    if (params.caller === proposal.proposer) {
      throw new MockEscrowError("cannot_confirm_own_proposal", "Proposer cannot accept their own proposal");
    }
    if (params.caller !== record.payer && params.caller !== record.beneficiary) {
      throw new MockEscrowError("unauthorized", "Only the counterparty can accept settlement");
    }
    record.status = DISPUTED;
    delete record.settlementProposal;
    record.lastLedgerSequence += 1;
  }

  setHashlock(params: SetHashlockParams): void {
    assertAddress(params.caller, "caller");
    const record = this.requireEscrow(params.escrowId);
    if (record.status !== "Funded") {
      throw new MockEscrowError("invalid_status", "Hashlock requires a Funded escrow");
    }
    if (params.caller !== record.payer && params.caller !== this.admin) {
      throw new MockEscrowError("unauthorized", "Only the payer or admin can set the hashlock");
    }
    record.hashlockHex = parseHashlockBytes(params.hashlock).toString("hex");
  }

  releaseWithPreimage(params: ReleaseWithPreimageParams): void {
    const record = this.requireEscrow(params.escrowId);
    if (record.status !== "Funded") {
      throw new MockEscrowError("invalid_status", `Escrow is ${record.status}, expected Funded`);
    }
    if (!record.hashlockHex) {
      throw new MockEscrowError("hashlock_not_set", "Escrow has no hashlock");
    }
    if (params.expectedHashlock !== undefined && !verifyPreimageMatchesHashlock(params.preimage, params.expectedHashlock)) {
      throw new MockEscrowError("invalid_preimage", "Preimage does not match expectedHashlock");
    }
    const digest = computeHashlockDigest(params.preimage).toString("hex");
    if (digest !== record.hashlockHex) {
      throw new MockEscrowError("invalid_preimage", "Preimage does not match hashlock");
    }
    record.status = DISBURSED;
    record.lastLedgerSequence += 1;
  }

  getEscrow(escrowId: bigint): EscrowRecordView {
    const record = this.requireEscrow(escrowId);
    const { payer, beneficiary, token, amount, profileHashHex, status, unlockTimestamp } = record;
    return { payer, beneficiary, token, amount, profileHashHex, status, unlockTimestamp };
  }

  getEscrowsPaginated(startId: bigint, limit: number): EscrowEntry[] {
    if (startId < 0n) throw new MockEscrowError("invalid_id", "startId cannot be negative");
    if (!Number.isInteger(limit) || limit < 0) throw new MockEscrowError("invalid_limit", "limit must be a non-negative integer");
    const entries: EscrowEntry[] = [];
    for (let id = startId + 1n; id <= this.counter && entries.length < limit; id += 1n) {
      const record = this.escrows.get(id);
      if (record) entries.push({ escrowId: id, record: this.toEscrow(record) });
    }
    return entries;
  }

  async *iterateAllEscrows(pageSize = 50): AsyncIterableIterator<EscrowEntry> {
    let cursor = 0n;
    while (cursor < this.counter) {
      const page = this.getEscrowsPaginated(cursor, pageSize);
      if (page.length === 0) break;
      for (const entry of page) yield entry;
      cursor = page[page.length - 1]!.escrowId;
      if (page.length < pageSize) break;
    }
  }

  createStream(params: CreateStreamParams): bigint {
    assertAddress(params.payer, "payer");
    assertAddress(params.beneficiary, "beneficiary");
    assertAddress(params.token, "token");
    assertPositive(params.ratePerSecond, "ratePerSecond");
    assertPositive(params.durationSeconds, "durationSeconds");
    this.streamCounter += 1n;
    const streamId = this.streamCounter;
    this.streams.set(streamId, {
      streamId,
      payer: params.payer,
      beneficiary: params.beneficiary,
      token: params.token,
      ratePerSecond: params.ratePerSecond,
      lastWithdrawn: this.now,
      endTime: this.now + params.durationSeconds,
      terminated: false,
    });
    return streamId;
  }

  streamWithdraw(streamId: bigint, caller?: string): bigint {
    const stream = this.requireStream(streamId);
    if (stream.terminated) throw new MockEscrowError("stream_terminated", "Stream is terminated");
    if (caller !== undefined && caller !== stream.beneficiary) {
      throw new MockEscrowError("unauthorized", "Only the beneficiary can withdraw");
    }
    const end = this.now < stream.endTime ? this.now : stream.endTime;
    const elapsed = end > stream.lastWithdrawn ? end - stream.lastWithdrawn : 0n;
    stream.lastWithdrawn = end;
    return elapsed * stream.ratePerSecond;
  }

  terminateStream(params: TerminateStreamParams): bigint {
    assertAddress(params.payer, "payer");
    const stream = this.requireStream(params.streamId);
    if (params.payer !== stream.payer) throw new MockEscrowError("unauthorized", "Only the payer can terminate");
    if (stream.terminated) throw new MockEscrowError("stream_terminated", "Stream is already terminated");
    const end = this.now < stream.endTime ? this.now : stream.endTime;
    const elapsed = end > stream.lastWithdrawn ? end - stream.lastWithdrawn : 0n;
    stream.lastWithdrawn = end;
    stream.terminated = true;
    return elapsed * stream.ratePerSecond;
  }

  getStream(streamId: bigint): EscrowStream {
    const { streamId: _id, ...stream } = this.requireStream(streamId);
    return stream;
  }

  anchorStake(params: { anchor: string; token: string; amount: bigint }): void {
    assertAddress(params.anchor, "anchor");
    assertAddress(params.token, "token");
    assertPositive(params.amount, "amount");
    const key = `${params.anchor}:${params.token}`;
    const prev = this.stakes.get(key);
    this.stakes.set(key, {
      token: params.token,
      amount: (prev?.amount ?? 0n) + params.amount,
      stakedAt: this.now,
    });
  }

  anchorUnstake(params: { anchor: string; token: string }): bigint {
    assertAddress(params.anchor, "anchor");
    assertAddress(params.token, "token");
    const key = `${params.anchor}:${params.token}`;
    const stake = this.stakes.get(key);
    if (!stake) throw new MockEscrowError("no_stake_found", "No stake found for anchor");
    this.stakes.delete(key);
    return stake.amount;
  }

  slashAnchorStake(params: {
    caller: string;
    anchor: string;
    slashAmount: bigint;
    token: string;
    slashRecipient: string;
  }): void {
    assertAddress(params.caller, "caller");
    assertAddress(params.anchor, "anchor");
    assertAddress(params.token, "token");
    assertAddress(params.slashRecipient, "slashRecipient");
    if (params.caller !== this.admin) throw new MockEscrowError("unauthorized", "Only the admin can slash stakes");
    assertPositive(params.slashAmount, "slashAmount");
    const key = `${params.anchor}:${params.token}`;
    const stake = this.stakes.get(key);
    if (!stake) throw new MockEscrowError("no_stake_found", "No stake found for anchor");
    if (stake.amount < params.slashAmount) throw new MockEscrowError("insufficient_stake", "Insufficient stake");
    stake.amount -= params.slashAmount;
  }

  getAnchorStake(anchor: string, token?: string): { token: string; amount: bigint; stakedAt: bigint } {
    assertAddress(anchor, "anchor");
    const resolvedToken = token ?? [...this.whitelistedTokens][0];
    if (!resolvedToken) throw new MockEscrowError("no_stake_found", "No stake found for anchor");
    assertAddress(resolvedToken, "token");
    const stake = this.stakes.get(`${anchor}:${resolvedToken}`);
    if (!stake) throw new MockEscrowError("no_stake_found", "No stake found for anchor");
    return { ...stake };
  }

  releaseSplit(params: {
    escrowId: bigint;
    caller: string;
    commitments: DisbursementCommitment[];
  }): void {
    const record = this.requireEscrow(params.escrowId);
    assertAddress(params.caller, "caller");
    if (record.status !== "Funded") throw new MockEscrowError("invalid_status", "Escrow is not Funded");
    if (params.caller !== record.payer && params.caller !== this.admin) {
      throw new MockEscrowError("unauthorized", "Only the payer or admin can release");
    }
    if (!Array.isArray(params.commitments) || params.commitments.length < 1 || params.commitments.length > 20) {
      throw new MockEscrowError("empty_disbursement", "commitments must contain between 1 and 20 entries");
    }
    let total = 0n;
    for (const commitment of params.commitments) {
      assertAddress(commitment.recipient, "recipient");
      assertPositive(commitment.amount, "commitment amount");
      assertHex32(commitment.commitmentHashHex, "commitmentHashHex");
      total += commitment.amount;
    }
    if (total !== record.amount) {
      throw new MockEscrowError("disbursement_mismatch", "Commitment amounts must sum to the escrowed amount");
    }
    record.status = DISBURSED;
    record.lastLedgerSequence += 1;
  }

  getCounter(): bigint {
    return this.counter;
  }

  getAdmin(): string {
    return this.admin;
  }

  getTreasury(): string {
    return this.treasury;
  }

  getFeeBps(): number {
    return this.feeBps;
  }

  private requireEscrow(escrowId: bigint): MockEscrowRecord {
    if (typeof escrowId !== "bigint" || escrowId < 0n) {
      throw new MockEscrowError("invalid_id", "escrowId must be a non-negative u64");
    }
    const record = this.escrows.get(escrowId);
    if (!record) throw new MockEscrowError("escrow_not_found", `Escrow ${escrowId} was not found`);
    return record;
  }

  private requireStream(streamId: bigint): EscrowStream & { streamId: bigint } {
    const stream = this.streams.get(streamId);
    if (!stream) throw new MockEscrowError("stream_not_found", `Stream ${streamId} was not found`);
    return stream;
  }

  private toEscrow(record: MockEscrowRecord): Escrow {
    const { escrowId: _id, lastLedgerSequence: _seq, hashlockHex: _hash, settlementProposal: _p, ...escrow } = record;
    return {
      payer: escrow.payer,
      beneficiary: escrow.beneficiary,
      token: escrow.token,
      amount: escrow.amount,
      profileHashHex: escrow.profileHashHex,
      status: escrow.status,
      unlockTimestamp: escrow.unlockTimestamp,
    };
  }
}

/** Computes a deterministic 32-byte hex hash for fixture routing profiles. */
export function mockProfileHash(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
