// The banned-emails routes: super admins only, an address or `@domain` only,
// and banning twice is fine. Plain stubs stand in for the services.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: class {},
  PrismaTransaction: class {},
  PrismaService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AdminController } from '@gitroom/backend/api/routes/admin.controller';
import { BanEmailDto } from '@gitroom/nestjs-libraries/dtos/admin/banned.email.dto';

const admin = { id: 'u1', isSuperAdmin: true } as any;
const member = { id: 'u2', isSuperAdmin: false } as any;

const setup = () => {
  const banned = new Set<string>();
  const users = {
    banEmail: jest.fn(async (email: string) => {
      banned.add(email);
      return { email, banned: true };
    }),
    listBannedEmails: jest.fn(async () =>
      [...banned].map((email) => ({
        email,
        reason: null,
        createdAt: new Date(),
      }))
    ),
  };
  const controller = new AdminController(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    users as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { controller, users, banned };
};

const dto = async (body: any) => {
  const value = plainToInstance(BanEmailDto, body);
  return { value, errors: await validate(value) };
};

describe('/admin/banned-emails', () => {
  it('refuses someone who is not a super admin', async () => {
    const { controller, users } = setup();
    await expect(
      controller.banEmail(member, { email: '@example.com' } as any)
    ).rejects.toThrow('Unauthorized');
    await expect(controller.listBannedEmails(member)).rejects.toThrow(
      'Unauthorized'
    );
    expect(users.banEmail).not.toHaveBeenCalled();
    expect(users.listBannedEmails).not.toHaveBeenCalled();
  });

  it('accepts an address or a domain, trimmed and lower-cased', async () => {
    for (const [given, stored] of [
      ['Spam@Example.com', 'spam@example.com'],
      [' @Example.COM ', '@example.com'],
      ['@mail.example.co.uk', '@mail.example.co.uk'],
      ['@xn--bcher-kva.example', '@xn--bcher-kva.example'],
    ]) {
      const { value, errors } = await dto({ email: given, reason: 'abuse' });
      expect(errors).toHaveLength(0);
      expect(value.email).toBe(stored);
    }
  });

  it('refuses a malformed value', async () => {
    for (const email of [
      '',
      '@',
      'example.com',
      '@example',
      '@@example.com',
      'a@b@example.com',
      'a b@example.com',
      '@-example.com',
      '@example..com',
      'a@',
      '@example.12',
      '@example.-x',
      42,
      undefined,
    ]) {
      const { errors } = await dto({ email });
      expect(errors.length).toBeGreaterThan(0);
    }
    const { errors } = await dto({ email: '@example.com', reason: 7 });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('bans twice without an error and returns only the value and the flag', async () => {
    const { controller, banned } = setup();
    const first = await controller.banEmail(admin, {
      email: '@example.com',
    } as any);
    const second = await controller.banEmail(admin, {
      email: '@example.com',
    } as any);
    expect(first).toEqual({ email: '@example.com', banned: true });
    expect(second).toEqual(first);
    expect(banned.size).toBe(1);
    const list = await controller.listBannedEmails(admin);
    expect(list.map((row: any) => row.email)).toEqual(['@example.com']);
  });
});
