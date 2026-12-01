import { IsIn } from 'class-validator';

export class BasePlanCheckoutDto {
  @IsIn(['month', 'year'])
  interval: 'month' | 'year';
}
