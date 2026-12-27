import "server-only";
import { domainToASCII } from "node:url";

/**
 * Domains of mail services that anybody can get an address at. Nobody could add our record to
 * one of them anyway. The list is there so that the refusal says why.
 */
const PUBLIC_MAIL = new Set(
  `gmail.com googlemail.com outlook.com outlook.de outlook.fr outlook.es outlook.it outlook.jp outlook.com.br
   hotmail.com hotmail.co.uk hotmail.de hotmail.fr hotmail.es hotmail.it live.com live.co.uk live.de live.fr live.nl
   msn.com passport.com yahoo.com yahoo.co.uk yahoo.co.in yahoo.co.jp yahoo.de yahoo.fr yahoo.es yahoo.it yahoo.ca
   yahoo.com.br yahoo.com.au ymail.com rocketmail.com myyahoo.com icloud.com me.com mac.com aol.com aim.com
   proton.me protonmail.com protonmail.ch pm.me tutanota.com tutanota.de tutamail.com tuta.com tuta.io keemail.me
   gmx.com gmx.net gmx.de gmx.at gmx.ch web.de t-online.de freenet.de mail.com email.com zoho.com zohomail.com
   zohomail.eu yandex.com yandex.ru ya.ru mail.ru bk.ru inbox.ru list.ru internet.ru rambler.ru qq.com foxmail.com
   163.com 126.com yeah.net sina.com sina.cn sohu.com aliyun.com naver.com daum.net hanmail.net kakao.com
   fastmail.com fastmail.fm hey.com hushmail.com mailfence.com posteo.de posteo.net mailbox.org runbox.com
   orange.fr wanadoo.fr free.fr laposte.net sfr.fr libero.it virgilio.it tiscali.it btinternet.com sky.com
   comcast.net verizon.net att.net sbcglobal.net bellsouth.net cox.net charter.net shaw.ca rogers.com rediffmail.com
   uol.com.br bol.com.br terra.com.br duck.com simplelogin.com mozmail.com privaterelay.appleid.com
   mailinator.com guerrillamail.com 10minutemail.com yopmail.com maildrop.cc`.split(/\s+/),
);

export const isPublicMail = (domain: string): boolean => PUBLIC_MAIL.has(domain);

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN = new RegExp(`^(?:${LABEL}\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$`);

/** A domain as it is stored and compared: lower case, ASCII, without a dot at the end. Null when it is not one. */
export function parseDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const typed = raw.trim().replace(/^@/, "").replace(/\.$/, "");
  // `domainToASCII` drops or reads more than a name in some of these, so they never get there.
  if (typed === "" || typed.length > 253 || /[\s/\\?#@:%[\]]/.test(typed)) return null;
  const domain = domainToASCII(typed);
  return domain.length <= 253 && DOMAIN.test(domain) ? domain : null;
}

/** The domain behind the last `@`, however odd the rest is: a rule about a domain must not be escaped by a long name. */
export const domainOf = (email: string): string | null => (email.includes("@") ? parseDomain(email.slice(email.lastIndexOf("@") + 1)) : null);

/**
 * The parts of an email address, or null for anything that could be read in two ways. Only
 * plain ASCII before the `@`: a letter that only looks like another one would be a second
 * person with, on the screen, the same address.
 */
export function parseAddress(raw: unknown): { email: string; domain: string } | null {
  if (typeof raw !== "string" || raw.length > 254) return null;
  const found = /^([a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64})@([^@]+)$/.exec(raw.trim().toLowerCase());
  const domain = found && parseDomain(found[2]);
  // The same spelling as the domain that a company proved, or not that domain.
  if (!found || !domain || domain !== found[2]) return null;
  return { email: `${found[1]}@${domain}`, domain };
}
