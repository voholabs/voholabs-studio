import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

// A full address (name@example.com) or a whole domain (@example.com).
export const BANNED_EMAIL_SHAPE =
  /^[^@\s]*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/;

export class BanEmailDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value
  )
  @IsString()
  @MaxLength(320)
  @Matches(BANNED_EMAIL_SHAPE, {
    message: 'email must be an address or @domain',
  })
  email: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
