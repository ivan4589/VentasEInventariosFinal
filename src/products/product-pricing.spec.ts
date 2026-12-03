import { mergePrices, pricingData } from './product-pricing';

describe('product pricing', () => {
  const current = {
    purchasePrice: 100, priceNormal: 110, priceCamino: 115,
    priceEspecial: 105, priceMayorista: 103, minQuantityWholesale: 10,
  };

  it('recalcula porcentajes con precios editados sin modificar los demás', () => {
    expect(pricingData(mergePrices(current, { priceNormal: 115 }))).toEqual({
      ...current, priceNormal: 115, markupNormal: 15, markupCamino: 15,
      markupEspecial: 5, markupMayorista: 3,
    });
  });

  it('recalcula los porcentajes al cambiar solo el costo', () => {
    expect(pricingData(mergePrices(current, { purchasePrice: 110 })).markupNormal).toBe(0);
  });

  it('permite eliminar la configuración mayorista', () => {
    expect(pricingData(mergePrices(current, { priceMayorista: null }))).toMatchObject({
      priceMayorista: null, minQuantityWholesale: null, markupMayorista: 0,
    });
  });

  it.each([-1, NaN, Infinity, null])('rechaza precio normal inválido %s', (value) => {
    expect(() => mergePrices(current, { priceNormal: value as number })).toThrow();
  });

  it('rechaza cantidades mayoristas fraccionarias', () => {
    expect(() => mergePrices(current, { minQuantityWholesale: 1.5 })).toThrow();
  });

  it('maneja costo cero sin porcentajes infinitos', () => {
    expect(pricingData(mergePrices(current, { purchasePrice: 0 })).markupNormal).toBe(0);
  });
});
