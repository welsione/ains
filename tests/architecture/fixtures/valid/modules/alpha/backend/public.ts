import type { AlphaContract } from '../contracts/alpha.ts';
import { betaContractValue } from '../../beta/contracts/beta.ts';
import { alphaInternal } from './internal.ts';
export const alphaBackend = (): AlphaContract => ({ value: alphaInternal() + betaContractValue() });
