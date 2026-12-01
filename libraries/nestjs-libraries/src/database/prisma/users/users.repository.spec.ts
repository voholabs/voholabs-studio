// Banned addresses and banned domains. A plain stub stands in for Prisma and
// answers the where clause the way Postgres does: `equals` with
// `mode: 'insensitive'` ignores letter case, anything else compares exactly.
jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: class {},
  PrismaTransaction: class {},
}));
import { UsersRepository } from '@gitroom/nestjs-libraries/database/prisma/users/users.repository';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';

type Row = {
  id: string;
  email: string;
  reason: string | null;
  createdAt: Date;
};

const matches = (row: Row, where: any): boolean => {
  if (where.OR) {
    return where.OR.some((part: any) => matches(row, part));
  }
  const { equals, mode } = where.email;
  return mode === 'insensitive'
    ? row.email.toLowerCase() === equals.toLowerCase()
    : row.email === equals;
};

const setup = (emails: string[] = []) => {
  const rows: Row[] = emails.map((email, i) => ({
    id: `b${i}`,
    email,
    reason: null,
    createdAt: new Date(),
  }));
  const bannedEmail = {
    findFirst: jest.fn(async ({ where }: any) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { id: row.id } : null;
    }),
    upsert: jest.fn(async ({ where, create }: any) => {
      let row = rows.find((r) => r.email === where.email);
      if (!row) {
        row = { id: `b${rows.length}`, createdAt: new Date(), ...create };
        rows.push(row);
      }
      return { email: row.email };
    }),
    findMany: jest.fn(async () =>
      rows.map(({ email, reason, createdAt }) => ({ email, reason, createdAt }))
    ),
  };
  const repository = new UsersRepository(
    {} as any,
    {} as any,
    { model: { bannedEmail } } as any,
    {} as any
  );
  const service = new UsersService(
    repository,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { repository, service, rows, bannedEmail };
};

describe('UsersRepository.isEmailBanned', () => {
  it('still bans an exact address, in any letter case', async () => {
    const { repository } = setup(['Spam@Example.com']);
    expect(await repository.isEmailBanned('spam@example.com')).toBeTruthy();
    expect(await repository.isEmailBanned('SPAM@EXAMPLE.COM')).toBeTruthy();
    expect(await repository.isEmailBanned('other@example.com')).toBeNull();
  });

  it('bans every address at a banned domain, in any letter case', async () => {
    const { repository } = setup(['@example.com']);
    for (const email of [
      'one@example.com',
      'Two@Example.COM',
      ' three@example.com ',
    ]) {
      expect(await repository.isEmailBanned(email)).toBeTruthy();
    }
  });

  it('does not ban another domain, a subdomain or the parent domain', async () => {
    const { repository } = setup(['@mail.example.com']);
    for (const email of [
      'a@example.org',
      'a@sub.mail.example.com',
      'a@example.com',
      'a@notmail.example.com',
      'mail.example.com@example.org',
    ]) {
      expect(await repository.isEmailBanned(email)).toBeNull();
    }
  });

  it('a banned address does not ban the rest of its domain', async () => {
    const { repository } = setup(['spam@example.com']);
    expect(await repository.isEmailBanned('ham@example.com')).toBeNull();
  });
});

describe('UsersService banned emails', () => {
  it('refuses a banned domain with the closed-account message', async () => {
    const { service } = setup(['@example.com']);
    await expect(
      service.assertNotBanned('Someone@Example.com')
    ).rejects.toThrow('This account has been closed and cannot be reopened.');
    await expect(
      service.assertNotBanned('someone@example.org')
    ).resolves.toBeUndefined();
  });

  it('bans once and returns only the value and the flag', async () => {
    const { service, rows } = setup();
    expect(await service.banEmail('@example.com', 'abuse')).toEqual({
      email: '@example.com',
      banned: true,
    });
    expect(await service.banEmail('@example.com', 'again')).toEqual({
      email: '@example.com',
      banned: true,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe('abuse');
    await expect(service.assertNotBanned('x@example.com')).rejects.toThrow();
  });

  it('lists the email, reason and date of each ban', async () => {
    const { service, bannedEmail } = setup(['@example.com']);
    const list = await service.listBannedEmails();
    expect(Object.keys(list[0]).sort()).toEqual([
      'createdAt',
      'email',
      'reason',
    ]);
    expect(bannedEmail.findMany.mock.calls[0][0].select).toEqual({
      email: true,
      reason: true,
      createdAt: true,
    });
  });
});
