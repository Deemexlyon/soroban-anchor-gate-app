/**
 * Network presets and validation for the Soroban Anchor Gate contract client.
 *
 * The presets contain network connection settings. Only Testnet has a
 * repository-verified contract deployment; Mainnet and Standalone callers
 * must provide their own contract ID before creating a client.
 *
 * @packageDocumentation
 */

import { Networks } from "@stellar/stellar-sdk";
import type { ClientConfig } from "./index";
import { assertContractId, ValidationError } from "./validation";

export { ValidationError } from "./validation";

/** Supported Stellar network identities. Futurenet is a separate network. */
export type NetworkName = "testnet" | "mainnet" | "standalone";

/** Canonical passphrases for the supported network presets. */
export type NetworkPassphrase =
  | Networks.TESTNET
  | Networks.PUBLIC
  | Networks.STANDALONE;

/** Connection settings for one explicitly selected Stellar network. */
export interface NetworkConfig {
  /** Selected network; this is never inferred from the RPC URL. */
  readonly network: NetworkName;
  /** Soroban RPC endpoint. HTTPS is required except for local hosts. */
  readonly rpcUrl: string;
  /** Horizon endpoint, when configured. HTTPS is required except for local hosts. */
  readonly horizonUrl?: string;
  /** Canonical passphrase for `network`, used when building transactions. */
  readonly networkPassphrase: NetworkPassphrase;
  /** Deployed contract ID, when known or explicitly supplied by the caller. */
  readonly contractId?: string;
}

/** Allowed network customization. The selected network and passphrase stay fixed. */
export interface NetworkConfigOverrides {
  /** Custom HTTP(S) RPC endpoint for this network. */
  readonly rpcUrl?: string;
  /** Custom HTTP(S) Horizon endpoint for this network. */
  readonly horizonUrl?: string;
  /** Contract instance deployed on the selected network. */
  readonly contractId?: string;
}

/** Stellar Testnet network settings and the verified Anchor Gate deployment. */
export const TESTNET: Readonly<NetworkConfig> & {
  /** Identifies this preset as Stellar Testnet. */
  readonly network: "testnet";
  /** Repository-verified Anchor Gate Testnet deployment. */
  readonly contractId: string;
} = Object.freeze({
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  networkPassphrase: Networks.TESTNET,
  contractId:
    "CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT",
});

/**
 * Stellar Mainnet production settings using a public Soroban RPC endpoint. A
 * deployed contract ID must be supplied by the caller. Selecting this preset
 * only configures an unsigned client; it does not sign or submit transactions.
 */
export const MAINNET: Readonly<NetworkConfig> & {
  /** Identifies this preset as Stellar Mainnet. */
  readonly network: "mainnet";
} = Object.freeze({
  network: "mainnet",
  rpcUrl: "https://mainnet.sorobanrpc.com",
  horizonUrl: "https://horizon.stellar.org",
  networkPassphrase: Networks.PUBLIC,
});

/** Local Stellar Standalone settings; this is not the distinct Futurenet. */
export const STANDALONE: Readonly<NetworkConfig> & {
  /** Identifies this preset as a local Standalone network. */
  readonly network: "standalone";
} = Object.freeze({
  network: "standalone",
  rpcUrl: "http://localhost:8000/soroban/rpc",
  horizonUrl: "http://localhost:8000",
  networkPassphrase: Networks.STANDALONE,
});

const PRESETS: Readonly<Record<NetworkName, NetworkConfig>> = Object.freeze({
  testnet: TESTNET,
  mainnet: MAINNET,
  standalone: STANDALONE,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNetworkName(value: unknown): value is NetworkName {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(PRESETS, value)
  );
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Validates a URL and removes trailing slashes from its path.
 *
 * @param value - Candidate endpoint URL.
 * @param label - Human-readable field name used in error messages.
 * @returns The normalized URL with no trailing path slash.
 * @throws {ValidationError} If the URL is empty, malformed, not HTTP(S), or
 *   uses plain HTTP for a non-local host.
 */
function normalizeHttpUrl(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    throw new ValidationError(
      `${label} must be a non-empty absolute HTTP(S) URL`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ValidationError(
      `${label} is not a valid absolute URL: ${value}`
    );
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    throw new ValidationError(
      `${label} must use HTTP or HTTPS and include a host`
    );
  }

  if (parsed.protocol === "http:" && !isLocalHostname(parsed.hostname)) {
    throw new ValidationError(
      `${label} must use HTTPS; plain HTTP is only allowed for localhost`
    );
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  const userinfo = parsed.username
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
    : "";
  return `${parsed.protocol}//${userinfo}${parsed.host}${pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Validates and normalizes a Soroban RPC URL by removing trailing slashes.
 *
 * @param value - Candidate RPC endpoint.
 * @returns The normalized RPC URL.
 * @throws {ValidationError} If the URL is empty, malformed, or insecure.
 */
export function normalizeRpcUrl(value: unknown): string {
  return normalizeHttpUrl(value, "RPC URL");
}

/**
 * Validates and normalizes a Horizon URL by removing trailing slashes.
 *
 * @param value - Candidate Horizon endpoint.
 * @returns The normalized Horizon URL.
 * @throws {ValidationError} If the URL is empty, malformed, or insecure.
 */
export function normalizeHorizonUrl(value: unknown): string {
  return normalizeHttpUrl(value, "Horizon URL");
}

/**
 * Validates an HTTP(S) Soroban endpoint without performing a network request.
 *
 * @internal
 */
export function validateRpcUrl(value: unknown): asserts value is string {
  normalizeRpcUrl(value);
}

/**
 * Validates an HTTP(S) Horizon endpoint without performing a network request.
 *
 * @internal
 */
export function validateHorizonUrl(value: unknown): asserts value is string {
  normalizeHorizonUrl(value);
}

/**
 * Validates that a network configuration uses a supported identity and its
 * matching canonical Stellar passphrase.
 *
 * @param value - Candidate network configuration.
 * @throws {ValidationError} If the configuration or RPC/Horizon URL is malformed.
 * @throws {RangeError} If its network identity is unsupported.
 */
export function validateNetworkConfig(
  value: unknown
): asserts value is NetworkConfig {
  if (!isRecord(value)) {
    throw new ValidationError("Network configuration must be an object");
  }
  if (!isNetworkName(value.network)) {
    throw new RangeError(`Unsupported Stellar network: ${String(value.network)}`);
  }

  const preset = PRESETS[value.network];
  if (value.networkPassphrase !== preset.networkPassphrase) {
    throw new Error(
      `Network passphrase does not match the selected ${value.network} network`
    );
  }
  validateRpcUrl(value.rpcUrl);
  if (value.horizonUrl !== undefined) {
    validateHorizonUrl(value.horizonUrl);
  }

  if (value.contractId !== undefined) {
    assertContractId(value.contractId, "Network contractId");
  }
}

/**
 * Creates an independent network configuration with optional RPC, Horizon, or
 * contract overrides. URLs are normalized by removing trailing slashes. The RPC
 * URL never determines the network or changes its passphrase. Returned
 * configurations are frozen.
 *
 * @param network - Explicitly selected preset identity.
 * @param overrides - Optional RPC/Horizon endpoints and deployed contract ID.
 * @returns A frozen configuration for the selected network.
 * @throws {RangeError} If `network` is not Testnet, Mainnet, or Standalone.
 * @throws {ValidationError} If an override is malformed or attempts to replace
 *   the network identity or passphrase.
 *
 * @example
 * ```ts
 * const localTestnet = createNetworkConfig("testnet", {
 *   rpcUrl: "http://localhost:8000/soroban/rpc/",
 * });
 * // Keeps the Testnet passphrase and drops the trailing slash.
 * ```
 */
export function createNetworkConfig<N extends NetworkName>(
  network: N,
  overrides: NetworkConfigOverrides = {}
): NetworkConfig & {
  /** Selected preset identity; RPC overrides do not change this value. */
  readonly network: N;
} {
  if (!isNetworkName(network)) {
    throw new RangeError(`Unsupported Stellar network: ${String(network)}`);
  }
  if (!isRecord(overrides)) {
    throw new ValidationError("Network overrides must be an object");
  }
  for (const key of Object.keys(overrides)) {
    if (
      key !== "rpcUrl" &&
      key !== "horizonUrl" &&
      key !== "contractId"
    ) {
      throw new ValidationError(
        `Network override '${key}' is not supported; select a preset to change networks`
      );
    }
  }

  const preset = PRESETS[network];
  const rpcUrl = normalizeRpcUrl(
    overrides.rpcUrl === undefined ? preset.rpcUrl : overrides.rpcUrl
  );
  const rawHorizonUrl =
    overrides.horizonUrl === undefined
      ? preset.horizonUrl
      : overrides.horizonUrl;
  const horizonUrl =
    rawHorizonUrl === undefined
      ? undefined
      : normalizeHorizonUrl(rawHorizonUrl);
  const contractId =
    overrides.contractId === undefined
      ? preset.contractId
      : overrides.contractId;
  if (contractId !== undefined) {
    assertContractId(contractId, "Network contractId");
  }
  const config = Object.freeze({
    network,
    rpcUrl,
    ...(horizonUrl === undefined ? {} : { horizonUrl }),
    networkPassphrase: preset.networkPassphrase,
    ...(contractId === undefined ? {} : { contractId }),
  }) as NetworkConfig & { readonly network: N };
  validateNetworkConfig(config);
  return config;
}

/**
 * Combines a selected network with its deployed contract ID for
 * {@link EscrowGateClient}. Mainnet and Standalone require an explicit ID;
 * this package does not assume those deployments exist.
 *
 * @param networkConfig - A preset or customized network configuration.
 * @param contractId - Optional deployment ID; defaults to a verified preset ID.
 * @returns Client settings carrying the selected network and passphrase.
 * @throws {Error} If no contract ID is configured or the ID is invalid.
 *
 * @example
 * ```ts
 * const testnetClientConfig = createClientConfig(TESTNET);
 * const client = new EscrowGateClient(testnetClientConfig);
 * ```
 */
export function createClientConfig(
  networkConfig: NetworkConfig,
  contractId?: string
): ClientConfig {
  validateNetworkConfig(networkConfig);
  const selectedContractId =
    contractId === undefined ? networkConfig.contractId : contractId;
  if (!selectedContractId) {
    throw new ValidationError(
      `A valid contract ID is required for the ${networkConfig.network} network`
    );
  }
  assertContractId(
    selectedContractId,
    `A valid contract ID for the ${networkConfig.network} network`
  );

  return {
    contractId: selectedContractId,
    network: networkConfig.network,
    rpcUrl: networkConfig.rpcUrl,
    ...(networkConfig.horizonUrl === undefined
      ? {}
      : { horizonUrl: networkConfig.horizonUrl }),
    networkPassphrase: networkConfig.networkPassphrase,
  };
}
