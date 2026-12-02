import {
  IsBoolean,
  IsDefined,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Provider } from '@prisma/client';

export class CreateOrgUserDto {
  // New passwords only. Signing in (LoginUserDto) still accepts the shorter
  // passwords some existing accounts have.
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  @IsDefined()
  @ValidateIf((o) => !o.providerToken)
  password: string;

  @IsIn([
    'LOCAL',
    'GITHUB',
    'GOOGLE',
    'APPLE',
    'FARCASTER',
    'WALLET',
    'GENERIC',
  ])
  @IsDefined()
  provider: Provider;

  @IsString()
  @IsDefined()
  @ValidateIf((o) => !o.password)
  providerToken: string;

  @IsEmail()
  @IsDefined()
  @ValidateIf((o) => !o.providerToken)
  email: string;

  @IsString()
  @IsDefined()
  @MinLength(3)
  @MaxLength(128)
  company: string;

  datafast_visitor_id: string;

  // The box on the sign-up form. Optional here so that signing in through a
  // provider, which posts the same body, is not refused; creating an account
  // without it is refused in AuthService.
  @IsOptional()
  @IsBoolean()
  termsAccepted?: boolean;

  // The second box: they agree that we may contact them. Same rules as above.
  @IsOptional()
  @IsBoolean()
  contactConsent?: boolean;

  // Click ids of attribution tools (LeadJourney, ...) by the URL parameter
  // the app kept them from, checked by AttributionService
  attribution?: Record<string, string>;
}
