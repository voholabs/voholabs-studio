import {
  IsBoolean,
  IsDateString,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';

export class BaseWindowDto {
  // When the window ends, e.g. 2027-01-01T00:00:00Z. Must be in the future.
  @IsDateString()
  until: string;

  // Empty or false only reports what it would change.
  @IsOptional()
  @IsBoolean()
  apply?: boolean;
}

export class BasePlanOrganizationDto {
  @IsString()
  @IsNotEmpty()
  org: string;
}
