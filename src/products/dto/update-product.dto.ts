import { OmitType, PartialType } from '@nestjs/mapped-types';
import { IsOptional, IsString, MaxLength, MinLength, IsNumber, IsInt, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { CreateProductDto } from './create-product.dto';

export class UpdateProductDto extends PartialType(OmitType(CreateProductDto, ['priceMayorista', 'minQuantityWholesale'] as const)) {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  priceMayorista?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  minQuantityWholesale?: number | null;

  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  changeReason?: string;
}
