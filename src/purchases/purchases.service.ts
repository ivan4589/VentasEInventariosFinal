import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { $Enums } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { UpdatePurchaseDto } from './dto/update-purchase.dto';
import { PurchaseResponseDto } from './dto/purchase-response.dto';
import { pricingData, roundMoney } from '../products/product-pricing';

interface PreparedDetail {
  productId: string;
  providerId: string;
  categoryId: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  pricingConfigured: boolean;
  priceNormal: number;
  priceCamino: number;
  priceEspecial: number;
  priceMayorista: number | null;
  minQuantityWholesale: number | null;
  warehouseDistributions: Array<{
    warehouseId: string;
    quantity: number;
  }>;
}

interface PreparedProviderGroup {
  providerId: string;
  total: number;
  details: PreparedDetail[];
}

@Injectable()
export class PurchasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reportsService: ReportsService,
  ) {}

  private purchaseInclude(): any {
    return {
      user: true,
      providerGroups: {
        include: {
          provider: true,
          details: {
            include: {
              product: true,
              category: true,
              warehouseDistributions: {
                include: {
                  warehouse: true,
                },
                orderBy: {
                  warehouse: {
                    name: 'asc',
                  },
                },
              },
            },
          },
        },
      },
    };
  }

  private roundMoney(value: number): number {
    return roundMoney(value);
  }

  private roundQuantity(value: number): number {
    return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
  }

  private async recalculateWeightedPurchasePrice(
    prisma: any,
    productId: string,
  ): Promise<void> {
    const receivedDetails = await prisma.purchaseDetail.findMany({
      where: {
        productId,
        purchaseProvider: {
          status: $Enums.PurchaseProviderStatus.RECEIVED,
        },
      },
      select: {
        quantity: true,
        unitPrice: true,
      },
    });

    const totalQuantity = receivedDetails.reduce(
      (sum: number, detail: { quantity: number }) => sum + detail.quantity,
      0,
    );

    if (totalQuantity <= 0) {
      return;
    }

    const totalValue = receivedDetails.reduce(
      (
        sum: number,
        detail: {
          quantity: number;
          unitPrice: number;
        },
      ) => sum + detail.quantity * detail.unitPrice,
      0,
    );

    await prisma.product.update({
      where: {
        id: productId,
      },
      data: {
        purchasePrice: this.roundMoney(totalValue / totalQuantity),
      },
    });
  }

  private toResponse(purchase: any): PurchaseResponseDto {
    return {
      id: purchase.id,
      userId: purchase.userId,
      userName: purchase.user?.name || '',
      date: purchase.date,
      status: purchase.status,
      total: purchase.total,
      observations: purchase.observations,
      pdfUrl: purchase.pdfUrl
        ? `/api/documents/purchases/${purchase.id}`
        : undefined,
      providerGroups: (purchase.providerGroups || [])
        .sort((a: any, b: any) =>
          a.provider.companyName.localeCompare(b.provider.companyName),
        )
        .map((group: any) => ({
          id: group.id,
          providerId: group.providerId,
          providerName: group.provider?.companyName || '',
          status: group.status,
          total: group.total,
          receivedAt: group.receivedAt,
          cancelledAt: group.cancelledAt,
          details: (group.details || []).map((detail: any) => ({
            id: detail.id,
            productId: detail.productId,
            productName: detail.product?.name || '',
            categoryId: detail.categoryId,
            categoryName: detail.category?.name || '',
            quantity: detail.quantity,
            unitPrice: detail.unitPrice,
            subtotal: detail.subtotal,
            priceNormal: detail.priceNormal,
            priceCamino: detail.priceCamino,
            priceEspecial: detail.priceEspecial,
            priceMayorista: detail.priceMayorista,
            minQuantityWholesale: detail.minQuantityWholesale,
            warehouseDistributions: (detail.warehouseDistributions || []).map(
              (distribution: any) => ({
                id: distribution.id,
                warehouseId: distribution.warehouseId,
                warehouseName: distribution.warehouse?.name || '',
                warehouseCode: distribution.warehouse?.code || '',
                quantity: distribution.quantity,
              }),
            ),
          })),
        })),
      createdAt: purchase.createdAt,
      updatedAt: purchase.updatedAt,
    };
  }

  private async prepareProviderGroups(
    details: CreatePurchaseDto['details'],
  ): Promise<PreparedProviderGroup[]> {
    if (!details?.length) {
      throw new BadRequestException(
        'La compra debe tener al menos un producto',
      );
    }

    const productIds = details.map((detail) => detail.productId);

    const duplicatedProduct = productIds.find(
      (productId, index) => productIds.indexOf(productId) !== index,
    );

    if (duplicatedProduct) {
      throw new BadRequestException(
        'No se puede repetir el mismo producto en una compra',
      );
    }

    const products = await this.prisma.product.findMany({
      where: {
        id: {
          in: productIds,
        },
      },
      include: {
        provider: true,
        category: true,
      },
    });

    if (products.length !== productIds.length) {
      throw new BadRequestException(
        'Uno o más productos no existen o están desactivados',
      );
    }

    const productMap = new Map(
      products.map((product) => [product.id, product]),
    );

    const requestedWarehouseIds = Array.from(
      new Set(
        details.flatMap((detail) =>
          (detail.warehouseDistributions || []).map(
            (distribution) => distribution.warehouseId,
          ),
        ),
      ),
    );

    const [defaultWarehouse, requestedWarehouses] = await Promise.all([
      this.prisma.warehouse.findFirst({
        where: {
          isDefault: true,
          isActive: true,
        },
        select: {
          id: true,
          name: true,
        },
      }),
      requestedWarehouseIds.length > 0
        ? this.prisma.warehouse.findMany({
            where: {
              id: {
                in: requestedWarehouseIds,
              },
              isActive: true,
            },
            select: {
              id: true,
              name: true,
            },
          })
        : Promise.resolve([]),
    ]);

    if (!defaultWarehouse) {
      throw new BadRequestException(
        'No existe un almacén predeterminado activo',
      );
    }

    if (requestedWarehouses.length !== requestedWarehouseIds.length) {
      throw new BadRequestException(
        'Uno o más almacenes seleccionados no existen o están desactivados',
      );
    }

    const warehouseMap = new Map<string, { id: string; name: string }>(
      requestedWarehouses.map(
        (warehouse) => [warehouse.id, warehouse] as const,
      ),
    );

    const groupMap = new Map<string, PreparedProviderGroup>();

    for (const detail of details) {
      const product = productMap.get(detail.productId);

      if (!product) {
        throw new NotFoundException(
          `Producto ${detail.productId} no encontrado`,
        );
      }

      const subtotal = this.roundMoney(detail.quantity * detail.unitPrice);

      const hasWholesalePrice =
        detail.priceMayorista !== null && detail.priceMayorista !== undefined;

      const hasWholesaleMinimum =
        detail.minQuantityWholesale !== null &&
        detail.minQuantityWholesale !== undefined;

      const requestedDistributions = detail.warehouseDistributions?.length
        ? detail.warehouseDistributions
        : [
            {
              warehouseId: defaultWarehouse.id,
              quantity: detail.quantity,
            },
          ];

      const distributionWarehouseIds = requestedDistributions.map(
        (distribution) => distribution.warehouseId,
      );

      if (
        new Set(distributionWarehouseIds).size !==
        distributionWarehouseIds.length
      ) {
        throw new BadRequestException(
          `El producto "${product.name}" tiene un almacén repetido`,
        );
      }

      const distributedQuantity = this.roundQuantity(
        requestedDistributions.reduce(
          (sum, distribution) => sum + distribution.quantity,
          0,
        ),
      );

      if (
        Math.abs(distributedQuantity - this.roundQuantity(detail.quantity)) >
        0.000001
      ) {
        throw new BadRequestException(
          `La distribución de "${product.name}" debe sumar exactamente ${detail.quantity}`,
        );
      }

      for (const distribution of requestedDistributions) {
        if (
          distribution.warehouseId !== defaultWarehouse.id &&
          !warehouseMap.has(distribution.warehouseId)
        ) {
          throw new BadRequestException(
            `El almacén seleccionado para "${product.name}" no está disponible`,
          );
        }
      }

      const preparedDetail: PreparedDetail = {
        productId: product.id,
        providerId: product.providerId,
        categoryId: product.categoryId,
        quantity: detail.quantity,
        unitPrice: this.roundMoney(detail.unitPrice),
        subtotal,
        pricingConfigured: true,
        priceNormal: this.roundMoney(detail.priceNormal),
        priceCamino: this.roundMoney(detail.priceCamino ?? 0),
        priceEspecial: this.roundMoney(detail.priceEspecial ?? 0),
        priceMayorista: hasWholesalePrice
          ? this.roundMoney(detail.priceMayorista!)
          : null,
        minQuantityWholesale: hasWholesaleMinimum
          ? detail.minQuantityWholesale!
          : null,
        warehouseDistributions: requestedDistributions.map((distribution) => ({
          warehouseId: distribution.warehouseId,
          quantity: this.roundQuantity(distribution.quantity),
        })),
      };

      const existingGroup = groupMap.get(product.providerId);

      if (existingGroup) {
        existingGroup.details.push(preparedDetail);
        existingGroup.total = this.roundMoney(existingGroup.total + subtotal);
      } else {
        groupMap.set(product.providerId, {
          providerId: product.providerId,
          total: subtotal,
          details: [preparedDetail],
        });
      }
    }

    return Array.from(groupMap.values());
  }

  private getOverallStatus(
    groups: Array<{
      status: $Enums.PurchaseProviderStatus;
    }>,
  ): $Enums.PurchaseStatus {
    const hasPending = groups.some(
      (group) => group.status === $Enums.PurchaseProviderStatus.PENDING,
    );

    if (hasPending) {
      return $Enums.PurchaseStatus.PENDING;
    }

    const hasReceived = groups.some(
      (group) => group.status === $Enums.PurchaseProviderStatus.RECEIVED,
    );

    if (hasReceived) {
      return $Enums.PurchaseStatus.RECEIVED;
    }

    return $Enums.PurchaseStatus.CANCELLED;
  }

  private async synchronizePurchase(
    prisma: any,
    purchaseId: string,
  ): Promise<$Enums.PurchaseStatus> {
    const groups = await prisma.purchaseProvider.findMany({
      where: {
        purchaseId,
      },
      select: {
        status: true,
        total: true,
      },
    });

    const status = this.getOverallStatus(groups);

    const activeTotal = this.roundMoney(
      groups
        .filter(
          (group: any) =>
            group.status !== $Enums.PurchaseProviderStatus.CANCELLED,
        )
        .reduce((sum: number, group: any) => sum + group.total, 0),
    );

    await prisma.purchase.update({
      where: {
        id: purchaseId,
      },
      data: {
        status,
        total: activeTotal,
        pdfUrl: status === $Enums.PurchaseStatus.CANCELLED ? null : undefined,
      },
    });

    return status;
  }

  private async generateFinalPdf(
    purchaseId: string,
    status: $Enums.PurchaseStatus,
  ): Promise<void> {
    if (status !== $Enums.PurchaseStatus.RECEIVED) {
      return;
    }

    try {
      const pdfUrl = await this.reportsService.generatePurchasePDF(purchaseId);

      await this.prisma.purchase.update({
        where: {
          id: purchaseId,
        },
        data: {
          pdfUrl,
        },
      });
    } catch (error) {
      console.error('Error generando comprobante de compra:', error);
    }
  }

  private async resolveDetailWarehouseDistributions(
    prisma: any,
    detail: any,
  ): Promise<
    Array<{
      warehouseId: string;
      quantity: number;
      warehouse?: {
        name: string;
      };
    }>
  > {
    if (detail.warehouseDistributions?.length) {
      return detail.warehouseDistributions;
    }

    const defaultWarehouse = await prisma.warehouse.findFirst({
      where: {
        isDefault: true,
        isActive: true,
      },
      select: {
        id: true,
        name: true,
      },
    });

    if (!defaultWarehouse) {
      throw new BadRequestException(
        'No existe un almacén predeterminado activo',
      );
    }

    return [
      {
        warehouseId: defaultWarehouse.id,
        warehouse: defaultWarehouse,
        quantity: detail.quantity,
      },
    ];
  }

  private async incrementWarehouseStock(
    prisma: any,
    params: {
      warehouseId: string;
      productId: string;
      quantity: number;
      userId: number;
      referenceId: string;
      observations: string;
    },
  ): Promise<void> {
    const updatedStock = await prisma.warehouseStock.upsert({
      where: {
        warehouseId_productId: {
          warehouseId: params.warehouseId,
          productId: params.productId,
        },
      },
      create: {
        warehouseId: params.warehouseId,
        productId: params.productId,
        stock: params.quantity,
      },
      update: {
        stock: {
          increment: params.quantity,
        },
      },
      select: {
        stock: true,
      },
    });

    const newStock = this.roundQuantity(updatedStock.stock);

    await prisma.inventoryMovement.create({
      data: {
        warehouseId: params.warehouseId,
        productId: params.productId,
        userId: params.userId,
        type: $Enums.InventoryMovementType.PURCHASE_IN,
        quantity: params.quantity,
        previousStock: this.roundQuantity(newStock - params.quantity),
        newStock,
        referenceId: params.referenceId,
        observations: params.observations,
      },
    });
  }

  private async decrementWarehouseStock(
    prisma: any,
    params: {
      warehouseId: string;
      warehouseName: string;
      productId: string;
      productName: string;
      quantity: number;
      userId: number;
      referenceId: string;
      observations: string;
    },
  ): Promise<void> {
    const currentStock = await prisma.warehouseStock.findUnique({
      where: {
        warehouseId_productId: {
          warehouseId: params.warehouseId,
          productId: params.productId,
        },
      },
      select: {
        stock: true,
        reservedStock: true,
      },
    });

    if (
      !currentStock ||
      currentStock.stock - params.quantity < currentStock.reservedStock
    ) {
      throw new BadRequestException(
        `No se puede retirar ${params.quantity} de "${params.productName}" en ${params.warehouseName} porque el stock disponible es insuficiente`,
      );
    }

    const updatedStock = await prisma.warehouseStock.update({
      where: {
        warehouseId_productId: {
          warehouseId: params.warehouseId,
          productId: params.productId,
        },
      },
      data: {
        stock: {
          decrement: params.quantity,
        },
      },
      select: {
        stock: true,
      },
    });

    await prisma.inventoryMovement.create({
      data: {
        warehouseId: params.warehouseId,
        productId: params.productId,
        userId: params.userId,
        type: $Enums.InventoryMovementType.PURCHASE_CANCEL_OUT,
        quantity: params.quantity,
        previousStock: currentStock.stock,
        newStock: updatedStock.stock,
        referenceId: params.referenceId,
        observations: params.observations,
      },
    });
  }

  async create(
    createPurchaseDto: CreatePurchaseDto,
    userId: number,
    operationKey: string,
  ): Promise<PurchaseResponseDto> {
    const existing = await this.prisma.purchase.findFirst({
      where: { idempotencyKey: operationKey },
      select: { id: true },
    });
    if (existing) return this.findOne(existing.id);
    const groups = await this.prepareProviderGroups(createPurchaseDto.details);

    const total = this.roundMoney(
      groups.reduce((sum, group) => sum + group.total, 0),
    );

    const purchase = await this.prisma.purchase.create({
      data: {
        userId,
        idempotencyKey: operationKey,
        observations: createPurchaseDto.observations,
        total,
        providerGroups: {
          create: groups.map((group) => ({
            providerId: group.providerId,
            total: group.total,
            details: {
              create: group.details.map((detail) => ({
                productId: detail.productId,
                categoryId: detail.categoryId,
                quantity: detail.quantity,
                unitPrice: detail.unitPrice,
                subtotal: detail.subtotal,
                pricingConfigured: detail.pricingConfigured,
                priceNormal: detail.priceNormal,
                priceCamino: detail.priceCamino,
                priceEspecial: detail.priceEspecial,
                priceMayorista: detail.priceMayorista,
                minQuantityWholesale: detail.minQuantityWholesale,
                warehouseDistributions: {
                  create: detail.warehouseDistributions.map((distribution) => ({
                    warehouseId: distribution.warehouseId,
                    quantity: distribution.quantity,
                  })),
                },
              })),
            },
          })),
        },
      },
      include: this.purchaseInclude(),
    });

    return this.toResponse(purchase);
  }

  async update(
    id: string,
    updatePurchaseDto: UpdatePurchaseDto,
  ): Promise<PurchaseResponseDto> {
    const currentPurchase = await this.prisma.purchase.findUnique({
      where: {
        id,
      },
      include: {
        providerGroups: true,
      },
    });

    if (!currentPurchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    const allGroupsArePending = currentPurchase.providerGroups.every(
      (group) => group.status === $Enums.PurchaseProviderStatus.PENDING,
    );

    if (
      currentPurchase.status !== $Enums.PurchaseStatus.PENDING ||
      !allGroupsArePending
    ) {
      throw new BadRequestException(
        'La compra solo se puede editar antes de recibir o anular algÃºn proveedor',
      );
    }

    if (!updatePurchaseDto.details) {
      const updated = await this.prisma.purchase.update({
        where: {
          id,
        },
        data: {
          observations:
            updatePurchaseDto.observations !== undefined
              ? updatePurchaseDto.observations
              : currentPurchase.observations,
        },
        include: this.purchaseInclude(),
      });

      return this.toResponse(updated);
    }

    const groups = await this.prepareProviderGroups(updatePurchaseDto.details);

    const total = this.roundMoney(
      groups.reduce((sum, group) => sum + group.total, 0),
    );

    const updated = await this.prisma.$transaction(async (prisma) => {
      await prisma.purchaseProvider.deleteMany({
        where: {
          purchaseId: id,
        },
      });

      return prisma.purchase.update({
        where: {
          id,
        },
        data: {
          observations:
            updatePurchaseDto.observations !== undefined
              ? updatePurchaseDto.observations
              : currentPurchase.observations,
          total,
          providerGroups: {
            create: groups.map((group) => ({
              providerId: group.providerId,
              total: group.total,
              details: {
                create: group.details.map((detail) => ({
                  productId: detail.productId,
                  categoryId: detail.categoryId,
                  quantity: detail.quantity,
                  unitPrice: detail.unitPrice,
                  subtotal: detail.subtotal,
                  pricingConfigured: detail.pricingConfigured,
                  priceNormal: detail.priceNormal,
                  priceCamino: detail.priceCamino,
                  priceEspecial: detail.priceEspecial,
                  priceMayorista: detail.priceMayorista,
                  minQuantityWholesale: detail.minQuantityWholesale,
                  warehouseDistributions: {
                    create: detail.warehouseDistributions.map(
                      (distribution) => ({
                        warehouseId: distribution.warehouseId,
                        quantity: distribution.quantity,
                      }),
                    ),
                  },
                })),
              },
            })),
          },
        },
        include: this.purchaseInclude(),
      });
    });

    return this.toResponse(updated);
  }

  async receiveProvider(
    purchaseId: string,
    purchaseProviderId: string,
    userId: number,
  ): Promise<PurchaseResponseDto> {
    const existingStatus = await this.prisma.purchaseProvider.findFirst({
      where: { id: purchaseProviderId, purchaseId },
      select: { status: true },
    });
    if (existingStatus?.status === $Enums.PurchaseProviderStatus.RECEIVED) {
      return this.findOne(purchaseId);
    }

    const status = await this.prisma.$transaction(async (prisma) => {
      const group = await prisma.purchaseProvider.findFirst({
        where: {
          id: purchaseProviderId,
          purchaseId,
        },
        include: {
          purchase: true,
          details: {
            include: {
              product: true,
              warehouseDistributions: {
                include: {
                  warehouse: true,
                },
              },
            },
          },
        },
      });

      if (!group) {
        throw new NotFoundException('Proveedor de la compra no encontrado');
      }

      if (group.purchase.status === $Enums.PurchaseStatus.CANCELLED) {
        throw new BadRequestException('La compra estÃ¡ anulada');
      }

      if (group.status !== $Enums.PurchaseProviderStatus.PENDING) {
        throw new BadRequestException(
          'Solo se pueden recibir proveedores pendientes',
        );
      }

      for (const detail of group.details) {
        const product = detail.product;
        // Una propuesta pendiente no debe reemplazar una edición manual posterior.
        const laterPriceEdit = await prisma.dataAuditLog.findFirst({
          where: {
            entityType: 'PRODUCT',
            entityId: product.id,
            action: { in: ['PRODUCT_PRICES_UPDATED', 'PRODUCT_PURCHASE_PRICE_UPDATED'] },
            createdAt: { gt: detail.updatedAt },
          },
          select: { id: true },
        });
        if (laterPriceEdit) {
          throw new ConflictException('Los precios de ' + product.name +
            ' cambiaron después de preparar la compra. Revisa y actualiza la compra antes de recibirla');
        }
        const previousStockValue = product.stock * product.purchasePrice;
        const receivedStockValue = detail.quantity * detail.unitPrice;
        const stockAfterReceipt = product.stock + detail.quantity;
        const newPurchasePrice = this.roundMoney(
          stockAfterReceipt > 0
            ? (previousStockValue + receivedStockValue) / stockAfterReceipt
            : detail.unitPrice,
        );
        const warehouseDistributions =
          await this.resolveDetailWarehouseDistributions(prisma, detail);

        for (const distribution of warehouseDistributions) {
          await this.incrementWarehouseStock(prisma, {
            warehouseId: distribution.warehouseId,
            productId: product.id,
            quantity: distribution.quantity,
            userId,
            referenceId: group.id,
            observations: `Recepción de compra ${purchaseId} del proveedor ${group.providerId}`,
          });
        }

        const updateData: any = {
          stock: {
            increment: detail.quantity,
          },
          purchasePrice: newPurchasePrice,
        };

        if (detail.pricingConfigured) {
          if (
            detail.priceNormal === null ||
            detail.priceCamino === null ||
            detail.priceEspecial === null
          ) {
            throw new BadRequestException(
              `La configuraciÃ³n de precios para "${product.name}" estÃ¡ incompleta`,
            );
          }

          updateData.priceNormal = this.roundMoney(detail.priceNormal);
          updateData.priceCamino = this.roundMoney(detail.priceCamino);
          updateData.priceEspecial = this.roundMoney(detail.priceEspecial);
          updateData.priceMayorista =
            detail.priceMayorista === null
              ? null
              : this.roundMoney(detail.priceMayorista);
          updateData.minQuantityWholesale = detail.minQuantityWholesale;
        } else {
          // Compatibilidad con compras pendientes creadas antes
          // de guardar los precios propuestos en cada detalle.
          updateData.priceNormal = this.roundMoney(
            newPurchasePrice * (1 + product.markupNormal / 100),
          );
          updateData.priceCamino = this.roundMoney(
            newPurchasePrice * (1 + product.markupCamino / 100),
          );
          updateData.priceEspecial = this.roundMoney(
            newPurchasePrice * (1 + product.markupEspecial / 100),
          );

          if (product.priceMayorista !== null) {
            updateData.priceMayorista = this.roundMoney(
              newPurchasePrice * (1 + product.markupMayorista / 100),
            );
          }
        }

        Object.assign(updateData, pricingData({
          purchasePrice: newPurchasePrice,
          priceNormal: updateData.priceNormal,
          priceCamino: updateData.priceCamino,
          priceEspecial: updateData.priceEspecial,
          priceMayorista: updateData.priceMayorista ?? null,
          minQuantityWholesale: detail.pricingConfigured
            ? detail.minQuantityWholesale : product.minQuantityWholesale,
        }));
        const result = await prisma.product.updateMany({
          where: { id: product.id, updatedAt: product.updatedAt },
          data: updateData,
        });
        if (result.count !== 1) {
          throw new ConflictException('El producto cambió durante la recepción. Vuelve a intentar');
        }
      }

      await prisma.purchaseProvider.update({
        where: {
          id: group.id,
        },
        data: {
          status: $Enums.PurchaseProviderStatus.RECEIVED,
          receivedAt: new Date(),
          receivedById: userId,
          cancelledAt: null,
          cancelledById: null,
          cancellationReason: null,
        },
      });

      return this.synchronizePurchase(prisma, purchaseId);
    });

    await this.generateFinalPdf(purchaseId, status);

    return this.findOne(purchaseId);
  }

  async cancelProvider(
    purchaseId: string,
    purchaseProviderId: string,
    userId: number,
    reason: string,
  ): Promise<PurchaseResponseDto> {
    const status = await this.prisma.$transaction(async (prisma) => {
      const group = await prisma.purchaseProvider.findFirst({
        where: {
          id: purchaseProviderId,
          purchaseId,
        },
        include: {
          details: {
            include: {
              product: true,
              warehouseDistributions: {
                include: {
                  warehouse: true,
                },
              },
            },
          },
        },
      });

      if (!group) {
        throw new NotFoundException('Proveedor de la compra no encontrado');
      }

      if (group.status === $Enums.PurchaseProviderStatus.CANCELLED) {
        return this.synchronizePurchase(prisma, purchaseId);
      }

      if (group.status === $Enums.PurchaseProviderStatus.RECEIVED) {
        for (const detail of group.details) {
          const newStock = detail.product.stock - detail.quantity;

          if (newStock < 0) {
            throw new BadRequestException(
              `No se puede anular "${detail.product.name}" porque el stock quedarÃ­a negativo`,
            );
          }
        }

        for (const detail of group.details) {
          const warehouseDistributions =
            await this.resolveDetailWarehouseDistributions(prisma, detail);

          for (const distribution of warehouseDistributions) {
            await this.decrementWarehouseStock(prisma, {
              warehouseId: distribution.warehouseId,
              warehouseName:
                distribution.warehouse?.name || distribution.warehouseId,
              productId: detail.productId,
              productName: detail.product.name,
              quantity: distribution.quantity,
              userId,
              referenceId: group.id,
              observations: `Anulación de recepción de compra ${purchaseId}`,
            });
          }

          await prisma.product.update({
            where: {
              id: detail.productId,
            },
            data: {
              stock: {
                decrement: detail.quantity,
              },
            },
          });
        }
      }

      await prisma.purchaseProvider.update({
        where: {
          id: group.id,
        },
        data: {
          status: $Enums.PurchaseProviderStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledById: userId,
          cancellationReason: reason,
        },
      });

      for (const productId of new Set(
        group.details.map((detail) => detail.productId),
      )) {
        await this.recalculateWeightedPurchasePrice(prisma, productId);
      }

      return this.synchronizePurchase(prisma, purchaseId);
    });

    // Si quedan proveedores recibidos y ninguno pendiente,
    // se vuelve a generar el PDF excluyendo el proveedor anulado.
    await this.generateFinalPdf(purchaseId, status);

    return this.findOne(purchaseId);
  }

  async cancel(
    id: string,
    userId: number,
    reason: string,
  ): Promise<PurchaseResponseDto> {
    const existing = await this.prisma.purchase.findUnique({
      where: { id },
      select: { status: true },
    });
    if (existing?.status === $Enums.PurchaseStatus.CANCELLED) {
      return this.findOne(id);
    }
    await this.prisma.$transaction(async (prisma) => {
      const purchase = await prisma.purchase.findUnique({
        where: {
          id,
        },
        include: {
          providerGroups: {
            include: {
              details: {
                include: {
                  product: true,
                  warehouseDistributions: {
                    include: {
                      warehouse: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!purchase) {
        throw new NotFoundException('Compra no encontrada');
      }

      if (purchase.status === $Enums.PurchaseStatus.CANCELLED) {
        throw new BadRequestException('La compra ya estÃ¡ anulada');
      }

      const receivedDetails = purchase.providerGroups
        .filter(
          (group) => group.status === $Enums.PurchaseProviderStatus.RECEIVED,
        )
        .flatMap((group) => group.details);

      for (const detail of receivedDetails) {
        if (detail.product.stock - detail.quantity < 0) {
          throw new BadRequestException(
            `No se puede anular la compra porque "${detail.product.name}" quedarÃ­a con stock negativo`,
          );
        }
      }

      for (const detail of receivedDetails) {
        const warehouseDistributions =
          await this.resolveDetailWarehouseDistributions(prisma, detail);

        for (const distribution of warehouseDistributions) {
          await this.decrementWarehouseStock(prisma, {
            warehouseId: distribution.warehouseId,
            warehouseName:
              distribution.warehouse?.name || distribution.warehouseId,
            productId: detail.productId,
            productName: detail.product.name,
            quantity: distribution.quantity,
            userId,
            referenceId: detail.purchaseProviderId,
            observations: `Anulación de la compra ${id}`,
          });
        }

        await prisma.product.update({
          where: {
            id: detail.productId,
          },
          data: {
            stock: {
              decrement: detail.quantity,
            },
          },
        });
      }

      await prisma.purchaseProvider.updateMany({
        where: {
          purchaseId: id,
        },
        data: {
          status: $Enums.PurchaseProviderStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledById: userId,
          cancellationReason: reason,
        },
      });

      for (const productId of new Set(
        receivedDetails.map((detail) => detail.productId),
      )) {
        await this.recalculateWeightedPurchasePrice(prisma, productId);
      }

      await prisma.purchase.update({
        where: {
          id,
        },
        data: {
          status: $Enums.PurchaseStatus.CANCELLED,
          total: 0,
          pdfUrl: null,
          cancelledById: userId,
          cancellationReason: reason,
        },
      });
    });

    return this.findOne(id);
  }

  async findAll(filters?: {
    status?: $Enums.PurchaseStatus;
    providerId?: string;
    dateFrom?: Date;
    dateTo?: Date;
  }): Promise<PurchaseResponseDto[]> {
    const where: any = {};

    if (filters?.status) {
      where.status = filters.status;
    }

    if (filters?.providerId) {
      where.providerGroups = {
        some: {
          providerId: filters.providerId,
        },
      };
    }

    if (filters?.dateFrom || filters?.dateTo) {
      where.date = {};

      if (filters.dateFrom) {
        where.date.gte = filters.dateFrom;
      }

      if (filters.dateTo) {
        where.date.lte = filters.dateTo;
      }
    }

    const purchases = await this.prisma.purchase.findMany({
      where,
      include: this.purchaseInclude(),
      orderBy: {
        date: 'desc',
      },
    });

    return purchases.map((purchase) => this.toResponse(purchase));
  }

  async findOne(id: string): Promise<PurchaseResponseDto> {
    const purchase = await this.prisma.purchase.findUnique({
      where: {
        id,
      },
      include: this.purchaseInclude(),
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    return this.toResponse(purchase);
  }
}
