import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  EscrowGateClient,
  EscrowContractState,
  MOCK_ESCROW_FIXTURES,
  MockEscrowClient,
  MockEscrowError,
  computeHashlockDigest,
  computeProfileHash,
  createMockEscrowFixtures,
  formatHashlockHex,
  mockProfileHash,
} from "./index";
import { escrowToScVal, scValToEscrow } from "./encoding";

const accounts = MOCK_ESCROW_FIXTURES.accounts;
const createParams = MOCK_ESCROW_FIXTURES.createParams;

function assertMockError(code: string, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof MockEscrowError);
    assert.equal(error.code, code);
    return true;
  });
}

describe("MockEscrowClient", () => {
  test("exports usable fixtures with valid addresses and hashes", () => {
    const records = createMockEscrowFixtures();
    assert.equal(records.length, 2);
    assert.equal(records[0]!.status, EscrowContractState.Funded);
    assert.equal(records[0]!.payer, accounts.payer);
    assert.match(records[0]!.profileHashHex, /^[0-9a-f]{64}$/);
    const client = new EscrowGateClient({
      contractId: accounts.contractId,
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    // The fixture params are accepted by the real SDK argument builder.
    assert.equal(client.buildCreateEscrowTx(createParams).length, 6);
    assert.equal(mockProfileHash("routing"), computeProfileHash("routing"));
  });

  test("simulates create -> release state transition in memory", () => {
    const client = new MockEscrowClient();
    const id = client.createEscrow(createParams);
    assert.equal(id, 1n);
    assert.equal(client.getCounter(), 1n);
    assert.equal(client.getEscrow(id).status, EscrowContractState.Funded);

    client.releaseToAnchor({
      escrowId: id,
      caller: createParams.payer,
      anchorDisbursementAddress: accounts.anchor,
    });
    assert.equal(client.getEscrow(id).status, EscrowContractState.Disbursed);

    assertMockError("invalid_status", () =>
      client.releaseToAnchor({
        escrowId: id,
        caller: createParams.payer,
        anchorDisbursementAddress: accounts.anchor,
      })
    );
    assertMockError("invalid_status", () => client.refund(id));
  });

  test("simulates refund only after unlock time", () => {
    const client = new MockEscrowClient();
    const id = client.createEscrow(createParams);
    assertMockError("unlock_time_not_reached", () => client.refund(id));

    client.advanceTime(createParams.lockDurationSeconds);
    client.refund(id);
    assert.equal(client.getEscrow(id).status, EscrowContractState.Refunded);
    assertMockError("invalid_status", () => client.refund(id));
  });

  test("validates inputs like the real SDK builders", () => {
    const client = new MockEscrowClient();
    const gate = new EscrowGateClient({
      contractId: accounts.contractId,
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    const invalid = { ...createParams, amount: 0n };
    assert.throws(() => gate.buildCreateEscrowTx(invalid));
    assertMockError("invalid_amount", () => client.createEscrow(invalid));

    const badHash = { ...createParams, profileHashHex: "short" };
    assert.throws(() => gate.buildCreateEscrowTx(badHash));
    assertMockError("invalid_hash", () => client.createEscrow(badHash));

    const unknownToken = {
      ...createParams,
      token: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    };
    assertMockError("token_not_whitelisted", () => client.createEscrow(unknownToken));
  });

  test("whitelist changes, pagination, clone and dispute resolution", async () => {
    const client = new MockEscrowClient();
    const id1 = client.createEscrow(createParams);
    const id2 = client.createEscrow({ ...createParams, amount: 5_000_000n });

    assert.equal(client.getEscrowsPaginated(0n, 1).length, 1);
    const all = [];
    for await (const entry of client.iterateAllEscrows(1)) all.push(entry);
    assert.deepEqual(all.map((entry) => entry.escrowId), [id1, id2]);

    const copy = client.clone();
    copy.resolveDispute({
      escrowId: id1,
      caller: accounts.admin,
      payerBps: 4_000,
      beneficiaryBps: 6_000,
    });
    assert.equal(copy.getEscrow(id1).status, EscrowContractState.Disputed);
    assert.equal(client.getEscrow(id1).status, EscrowContractState.Funded);

    assertMockError("invalid_dispute_split", () =>
      copy.resolveDispute({
        escrowId: id2,
        caller: accounts.admin,
        payerBps: 4_000,
        beneficiaryBps: 5_999,
      })
    );

    client.setTokenWhitelist({
      caller: accounts.admin,
      token: createParams.token,
      whitelisted: false,
    });
    assert.equal(client.isTokenWhitelisted(createParams.token), false);
    assertMockError("token_not_whitelisted", () => client.createEscrow(createParams));
  });

  test("hashlock, stream, stake and split payout flows", () => {
    const client = new MockEscrowClient();
    const preimage = "release-secret";
    const hashlockHex = formatHashlockHex(computeHashlockDigest(preimage));
    const id = client.createEscrowWithParams({
      payer: createParams.payer,
      beneficiary: createParams.beneficiary,
      token: createParams.token,
      amount: createParams.amount,
      profileHashHex: createParams.profileHashHex,
      lockDuration: createParams.lockDurationSeconds,
      cancellationPenaltyBps: 100,
      hashlockHex,
    });
    assertMockError("invalid_preimage", () =>
      client.releaseWithPreimage({ escrowId: id, preimage: "wrong" })
    );
    client.releaseWithPreimage({ escrowId: id, preimage, expectedHashlock: hashlockHex });
    assert.equal(client.getEscrow(id).status, EscrowContractState.Disbursed);

    const splitId = client.createEscrow(createParams);
    assertMockError("disbursement_mismatch", () =>
      client.releaseSplit({
        escrowId: splitId,
        caller: createParams.payer,
        commitments: [
          {
            recipient: createParams.beneficiary,
            amount: 1n,
            commitmentHashHex: hashlockHex,
          },
        ],
      })
    );
    client.releaseSplit({
      escrowId: splitId,
      caller: createParams.payer,
      commitments: [
        {
          recipient: createParams.beneficiary,
          amount: createParams.amount,
          commitmentHashHex: hashlockHex,
        },
      ],
    });
    assert.equal(client.getEscrow(splitId).status, EscrowContractState.Disbursed);

    const streamId = client.createStream({
      payer: createParams.payer,
      beneficiary: createParams.beneficiary,
      token: createParams.token,
      ratePerSecond: 10n,
      durationSeconds: 100n,
    });
    client.advanceTime(25n);
    assert.equal(client.streamWithdraw(streamId, createParams.beneficiary), 250n);
    assert.equal(client.getStream(streamId).lastWithdrawn, client.now);

    client.anchorStake({
      anchor: accounts.anchor,
      token: createParams.token,
      amount: 1_000n,
    });
    assert.equal(client.getAnchorStake(accounts.anchor, createParams.token).amount, 1_000n);
    client.slashAnchorStake({
      caller: accounts.admin,
      anchor: accounts.anchor,
      slashAmount: 250n,
      token: createParams.token,
      slashRecipient: accounts.treasury,
    });
    assert.equal(client.getAnchorStake(accounts.anchor, createParams.token).amount, 750n);
    assert.equal(client.anchorUnstake({ anchor: accounts.anchor, token: createParams.token }), 750n);
  });

  test("escrow record round-trips through the SDK ScVal codecs", () => {
    const client = new MockEscrowClient();
    const id = client.createEscrow(createParams);
    const view = client.getEscrow(id);
    const decoded = scValToEscrow(
      escrowToScVal({
        payer: view.payer,
        beneficiary: view.beneficiary,
        token: view.token,
        amount: view.amount,
        profileHashHex: view.profileHashHex,
        status: "Funded",
        unlockTimestamp: view.unlockTimestamp,
      })
    );
    assert.deepEqual(decoded, {
      payer: view.payer,
      beneficiary: view.beneficiary,
      token: view.token,
      amount: view.amount,
      profileHashHex: view.profileHashHex,
      status: "Funded",
      unlockTimestamp: view.unlockTimestamp,
    });
  });
});
