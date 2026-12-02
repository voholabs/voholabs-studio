import { getT } from '@gitroom/react/translation/get.translation.service.backend';

export const dynamic = 'force-dynamic';
import { ReactNode } from 'react';
import loadDynamic from 'next/dynamic';
import { HeroComponent } from '@gitroom/frontend/components/auth/hero.component';
import { AttributionComponent } from '@gitroom/frontend/components/auth/attribution.component';
import { LogoTextComponent } from '@gitroom/frontend/components/ui/logo-text.component';
import { MantineWrapper } from '@gitroom/react/helpers/mantine.wrapper';
import { Toaster } from '@gitroom/react/toaster/toaster';
import {
  InstallAppComponent,
  ServiceWorkerComponent,
} from '@gitroom/frontend/components/layout/install.app.component';
const ReturnUrlComponent = loadDynamic(() => import('./return.url.component'));
const OAuthConnectNotice = loadDynamic(() => import('./oauth.connect.notice'));
export default async function AuthLayout({
  children,
}: {
  children: ReactNode;
}) {
  const t = await getT();

  return (
    <MantineWrapper>
      <Toaster />
      {/* Installing before signing in means one sign-in, inside the app */}
      <ServiceWorkerComponent />
      <InstallAppComponent />
      <div className="bg-[#091717] flex flex-1 p-[12px] gap-[12px] min-h-screen w-screen text-white">
        {/*<style>{`html, body {overflow-x: hidden;}`}</style>*/}
        <ReturnUrlComponent />
        <AttributionComponent />
        <div className="flex flex-col py-[40px] px-[20px] flex-1 lg:w-[600px] lg:flex-none rounded-[12px] text-white p-[12px] bg-[#10201F]">
          <div className="w-full max-w-[440px] mx-auto justify-center gap-[20px] h-full flex flex-col text-white">
            <LogoTextComponent />
            <OAuthConnectNotice />
            <div className="flex">{children}</div>
          </div>
        </div>
        <div className="flex-1 hidden lg:flex flex-col items-center justify-center">
          <HeroComponent />
        </div>
      </div>
    </MantineWrapper>
  );
}
