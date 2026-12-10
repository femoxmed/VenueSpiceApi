import { IsNumber, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class CorrectRefundTaxAllocationDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  taxPortion: number;

  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  note: string;
}
