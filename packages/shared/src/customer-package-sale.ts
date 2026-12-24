// S20-03b: one atomic "sell a package" request (package + one-line package order + optional
// payment). The package content is validated by the S13 schema inside the service; the client
// cannot send an order id (strict objects).
import { z } from 'zod';
import {
  customerOrderSchema,
  customerPaymentSchema,
  CUSTOMER_PAYMENT_METHODS,
  MAX_UNIT_PRICE_VND,
  paymentAmountSchema,
} from './customer-billing.ts';
import { customerPackageSchema } from './customer-package.ts';

export const customerPackageSaleBodySchema = z.strictObject({
  package: z.record(z.string(), z.unknown()),
  // S31-01: unit price for a catalogue package, discount for a custom one.
  sale: z
    .strictObject({
      branchId: z.uuid().transform((id) => id.toLowerCase()),
      unitPriceVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND).optional(),
      discountVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND).optional(),
    })
    .refine(
      (sale) => (sale.unitPriceVnd === undefined) !== (sale.discountVnd === undefined),
      'exactly one of unitPriceVnd and discountVnd',
    ),
  payment: z
    .strictObject({
      amountVnd: paymentAmountSchema,
      method: z.enum(CUSTOMER_PAYMENT_METHODS),
    })
    .nullable()
    .optional(),
});

export const customerPackageSaleSchema = z.strictObject({
  package: customerPackageSchema,
  order: customerOrderSchema,
  payment: customerPaymentSchema.nullable(),
});

export type CustomerPackageSaleBody = z.infer<typeof customerPackageSaleBodySchema>;
export type CustomerPackageSale = z.infer<typeof customerPackageSaleSchema>;
