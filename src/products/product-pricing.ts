import { BadRequestException } from '@nestjs/common';

export interface ProductPrices {
  purchasePrice: number;
  priceNormal: number;
  priceCamino: number;
  priceEspecial: number;
  priceMayorista: number | null;
  minQuantityWholesale: number | null;
}

export const PRICE_FIELDS = [
  'purchasePrice', 'priceNormal', 'priceCamino', 'priceEspecial',
  'priceMayorista', 'minQuantityWholesale',
] as const;

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function calculateMarkup(cost: number, price: number): number {
  return cost > 0 ? roundMoney((price / cost - 1) * 100) : 0;
}

export function pricingData(prices: ProductPrices) {
  return {
    ...prices,
    markupNormal: calculateMarkup(prices.purchasePrice, prices.priceNormal),
    markupCamino: calculateMarkup(prices.purchasePrice, prices.priceCamino),
    markupEspecial: calculateMarkup(prices.purchasePrice, prices.priceEspecial),
    markupMayorista: prices.priceMayorista === null
      ? 0 : calculateMarkup(prices.purchasePrice, prices.priceMayorista),
  };
}

export function mergePrices(current: ProductPrices, patch: Partial<ProductPrices>): ProductPrices {
  const result: ProductPrices = {
    purchasePrice: current.purchasePrice,
    priceNormal: current.priceNormal,
    priceCamino: current.priceCamino,
    priceEspecial: current.priceEspecial,
    priceMayorista: current.priceMayorista ?? null,
    minQuantityWholesale: current.minQuantityWholesale ?? null,
  };
  for (const key of PRICE_FIELDS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null && (key === 'priceMayorista' || key === 'minQuantityWholesale')) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
        (key === 'minQuantityWholesale' && !Number.isInteger(value))) {
      throw new BadRequestException('Valor de precio o cantidad mayorista inválido: ' + key);
    }
    Object.assign(result, { [key]: key === 'minQuantityWholesale' ? value : roundMoney(value) });
  }
  if (patch.priceMayorista === null || patch.minQuantityWholesale === null ||
      patch.priceMayorista === 0 || patch.minQuantityWholesale === 0) {
    result.priceMayorista = null;
    result.minQuantityWholesale = null;
  } else if (patch.priceMayorista !== undefined || patch.minQuantityWholesale !== undefined) {
    if (!(Number(result.priceMayorista) > 0 && Number(result.minQuantityWholesale) > 0)) {
      throw new BadRequestException('Indica un precio mayorista y una cantidad mínima mayores a cero');
    }
  }
  return result;
}
