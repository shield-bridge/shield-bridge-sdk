// ---------------------------------------------------------------------------
// Contract addresses
// ---------------------------------------------------------------------------

/**
 * Shield Bridge contract addresses (V2 factory architecture).
 * Factory manages individual sapling set contracts for each asset.
 */
export const shieldBridgeContract = {
  mainnet: 'KT1WqGXxe5Anam6Hm6zQqGmaXdtZrzZRynnw',
  shadownet: 'KT1Q81ZGgciw6tLfbwuPuYiJ8WyxkwzJeESQ',
};

/**
 * @deprecated Use shieldBridgeContract (V2) instead
 * Factory contract addresses for V2 architecture
 */
export const saplingFactoryContract = shieldBridgeContract;

/**
 * @deprecated Use shieldBridgeContract (V2) for new integrations
 * Map contract addresses for V1 architecture (legacy)
 */
export const saplingMapContract = {
  mainnet: 'KT1RYEs6rfXgHqeb2XzfHKRii5NsNyKbS6WM',
  shadownet: '', // Not deploying V1 Map contract on shadownet
};

/**
 * @deprecated Use shieldBridgeContract (V2) or saplingMapContract (V1)
 * Kept for backward compatibility — points to V1 map contract
 */
export const saplingStateMapContract = saplingMapContract;

// ---------------------------------------------------------------------------
// TzKT API
// ---------------------------------------------------------------------------

export const tzktApiMap: Record<string, string> = {
  mainnet: 'https://api.tzkt.io',
  shadownet: 'https://api.shadownet.tzkt.io',
};

// ---------------------------------------------------------------------------
// Sapling proving parameters
// ---------------------------------------------------------------------------

/**
 * SHA-256 of the Sapling Groth16 proving parameters (the Zcash "sapling-spend.params" /
 * "sapling-output.params" files shipped in dist/). The parameters are checked against
 * these before the prover uses them, wherever they are loaded from.
 */
export const saplingParamsSha256 = {
  spend: '8e48ffd23abb3a5fd9c5589204f32d9c31285a04b78096ba40a79b75677efc13',
  output: '2f0ebbcbb9bb0bcffe95a397e7eba89c29eb4dde6191c339db88570e3f3fb0e4',
};
