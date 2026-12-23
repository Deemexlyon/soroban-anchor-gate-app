/**
 * Shared input-validation guards for the Soroban Anchor Gate contract client.
 *
 * Centralizes StrKey (`G...` account and `C...` contract) and positive stroop
 * amount checks so config, encoding, and client helpers report consistent
 * errors.
 *
 * @packageDocumentation
 */

import { StrKey } from "@stellar/stellar-sdk";

/**
 * Error thrown when caller-supplied input fails SDK validation.
 *
 * Extends {@link TypeError} so existing callers that catch `TypeError` keep
 * working.
 */
export class ValidationError extends TypeError {
  /**
   * @param message - Description of the invalid input.
   */
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/**
 * Asserts that a value is a canonical Stellar Ed25519 public key (`G...`).
 *
 * @param value - Candidate public key.
 * @param label - Field or value name used in the error message.
 * @throws {ValidationError} If the value is not a trimmed canonical `G...` key.
 */
export function assertPublicKey(
  value: unknown,
  label = "public key"
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    !StrKey.isValidEd25519PublicKey(value)
  ) {
    throw new ValidationError(
      `${label} must be a valid Stellar Ed25519 public key (G...)`
    );
  }
}

/**
 * Asserts that a value is a canonical Stellar contract ID (`C...`).
 *
 * @param value - Candidate contract ID.
 * @param label - Field or value name used in the error message.
 * @throws {ValidationError} If the value is not a trimmed canonical `C...` ID.
 */
export function assertContractId(
  value: unknown,
  label = "contract ID"
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    !StrKey.isValidContract(value)
  ) {
    throw new ValidationError(
      `${label} must be a valid Stellar contract ID (C...)`
    );
  }
}

/**
 * Asserts that a value is a positive integer amount in stroops.
 *
 * @param value - Candidate stroop amount.
 * @param label - Field or value name used in the error message.
 * @throws {ValidationError} If the value is not a positive `bigint`.
 */
export function assertPositiveStroops(
  value: unknown,
  label = "amount"
): asserts value is bigint {
  if (typeof value !== "bigint" || value <= 0n) {
    throw new ValidationError(
      `${label} must be greater than zero (positive bigint stroops)`
    );
  }
}

/**
 * Checks whether a value is a canonical, trimmed Stellar account or contract
 * address without throwing.
 *
 * @param value - Candidate `G...` or `C...` StrKey.
 * @returns `true` when the value is a valid formatted Stellar address.
 */
export function isValidStellarAddress(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    return false;
  }
  return (
    StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value)
  );
}
