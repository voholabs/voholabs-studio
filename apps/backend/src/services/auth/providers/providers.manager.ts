import { BadRequestException, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Provider } from '@prisma/client';
import { AuthProviderAbstract } from '@gitroom/backend/services/auth/providers.interface';

@Injectable()
export class AuthProviderManager {
  constructor(private _moduleRef: ModuleRef) {}

  // The providers whose stored addresses were verified by the provider.
  emailVerifyingProviders(): Provider[] {
    const metadata =
      Reflect.getMetadata('auth-provider', AuthProviderAbstract) || [];

    return metadata
      .filter(
        (m: any) =>
          this._moduleRef.get(m.target, { strict: false })?.verifiesEmail
      )
      .map((m: any) => m.provider);
  }

  getProvider(provider: string): AuthProviderAbstract {
    const metadata =
      Reflect.getMetadata('auth-provider', AuthProviderAbstract) || [];

    const found = metadata.find(
      (m: any) => m.provider === provider
    );

    if (!found) {
      throw new BadRequestException(`Auth provider ${provider} not found`);
    }

    return this._moduleRef.get(found.target, { strict: false });
  }
}
