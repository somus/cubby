// vCards for the tests. CONTACTS_V3 is the CLI's import fixture (packages/cli/fixtures), as
// contacts-card.json beside this file is its export one. The Apple cards are built from what
// Contacts on macOS and iOS writes in vCard 3.0, and what SabreDAV's VCardConverter maps: item
// groups with X-ABLabel and Apple's `_$!<Name>!$_` labels, X-ABADR, X-ABDATE, X-ABRELATEDNAMES,
// X-SOCIALPROFILE, X-APPLE-OMIT-YEAR, inline JPEG photos, and X-ADDRESSBOOKSERVER-KIND group cards.

/** A vCard's lines with CRLF line breaks; a line that starts with a space continues the one before. */
const vcf = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`;

export const CONTACTS_V3 = vcf(
  "BEGIN:VCARD",
  "VERSION:3.0",
  "UID:urn:uuid:9b6f1c1e-0000-4000-8000-000000000001",
  "FN:Dr. John Smith\\, Jr.",
  "N:Smith;John;Quincy,Q.;Dr.;Jr.",
  "NICKNAME:Johnny,JJ",
  "EMAIL;TYPE=INTERNET,WORK,pref:john@example.com",
  "TEL;TYPE=CELL:+1 555 0100",
  "TEL;TYPE=HOME;TYPE=VOICE:+1 555 0101",
  "ADR;TYPE=HOME:;Apt 4;1 Main St;Springfield;IL;62701;USA",
  "ORG:Acme;R&D",
  "TITLE:Engineer",
  "ROLE:Lead",
  "NOTE:First line\\nSecond\\; with a semicolon",
  "BDAY:1985-04-12",
  "PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ",
  " SkZJRgABAQ==",
  "CATEGORIES:friends,work",
  "X-MAILER:Some Client\\, 2.0",
  "item1.X-ABLabel:Custom",
  "LABEL;TYPE=HOME:1 Main St\\nSpringfield",
  "END:VCARD"
);

const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLCwwMTQ0NB8nOT04MjwuMzQy/9k=";

/** A person as Contacts on macOS exports one, with what of it does not round-trip (see APPLE_ROUND_TRIP). */
export const APPLE_EXPORT = vcf(
  "BEGIN:VCARD",
  "VERSION:3.0",
  "PRODID:-//Apple Inc.//macOS 14.4//EN",
  "N:Appleseed;John;Q.;Dr.;Jr.",
  "FN:Dr. John Q. Appleseed Jr.",
  "NICKNAME:Johnny",
  "X-PHONETIC-FIRST-NAME:Jon",
  "ORG:Example Corp\\, Inc.;Engineering",
  "TITLE:Software Engineer",
  "EMAIL;type=INTERNET;type=WORK;type=pref:john@work.example",
  "EMAIL;type=INTERNET;type=HOME:johnny@home.example",
  "item1.EMAIL;type=INTERNET:jq@gym.example",
  "item1.X-ABLabel:Gym",
  "TEL;type=CELL;type=VOICE;type=pref:+1 (408) 555-0100",
  "TEL;type=IPHONE;type=CELL;type=VOICE:+1 (408) 555-0101",
  "TEL;type=WORK;type=VOICE:+1 (408) 555-0102",
  "TEL;type=HOME;type=FAX:+1 (408) 555-0103",
  "TEL;type=MAIN:+1 (408) 555-0105",
  "item2.TEL:+1 (408) 555-0104",
  "item2.X-ABLabel:_$!<Other>!$_",
  "item3.ADR;type=HOME;type=pref:;;1 Infinite Loop;Cupertino;CA;95014;United States",
  "item3.X-ABADR:us",
  "item4.ADR;type=WORK:;;1 Example Park Way;Cupertino;CA;95014;United States",
  "item4.X-ABADR:us",
  "item5.URL;type=pref:https://www.example.com",
  "item5.X-ABLabel:_$!<HomePage>!$_",
  "item6.URL:https://blog.example/john",
  "item6.X-ABLabel:blog",
  "BDAY;value=date:1955-02-24",
  "item7.X-ABDATE;type=pref:2004-08-31",
  "item7.X-ABLabel:_$!<Anniversary>!$_",
  "item8.X-ABDATE:2010-06-15",
  "item8.X-ABLabel:Graduation",
  "item9.X-ABRELATEDNAMES;type=pref:Jane Appleseed",
  "item9.X-ABLabel:_$!<Spouse>!$_",
  "item10.X-ABRELATEDNAMES:Bob Appleseed",
  "item10.X-ABLabel:_$!<Brother>!$_",
  "X-SOCIALPROFILE;type=twitter;x-user=jappleseed;x-userid=12345:https://twitter.com/jappleseed",
  "X-SOCIALPROFILE;type=linkedin;x-user=john-appleseed:https://www.linkedin.com/in/john-appleseed",
  "IMPP;X-SERVICE-TYPE=Skype;type=HOME;type=pref:skype:john.appleseed",
  String.raw`NOTE:Met at the conference\, 2019.\nLikes coffee\; no sugar.`,
  `PHOTO;ENCODING=b;TYPE=JPEG;X-ABCROP-RECTANGLE=ABClipRect_1&0&0&64&64&abc:${JPEG.slice(0, 40)}`,
  ` ${JPEG.slice(40, 80)}`,
  ` ${JPEG.slice(80)}`,
  "CATEGORIES:Friends,Work",
  "UID:5B9E0F3A-1C2D-4E5F-8A9B-0C1D2E3F4A5B",
  "REV:2024-03-14T09:26:53Z",
  "END:VCARD"
);

/** APPLE_EXPORT less what the JSON cannot keep: X-ABDATE's and X-ABRELATEDNAMES's TYPE=pref, X-USERID. */
export const APPLE_ROUND_TRIP = APPLE_EXPORT.replace(
  "item7.X-ABDATE;type=pref:",
  "item7.X-ABDATE:"
)
  .replace("item9.X-ABRELATEDNAMES;type=pref:", "item9.X-ABRELATEDNAMES:")
  .replace(";x-userid=12345", "");

/** A group as Contacts on iOS writes it to a CardDAV server: membership lives only in the group card. */
export const APPLE_GROUP = vcf(
  "BEGIN:VCARD",
  "VERSION:3.0",
  "PRODID:-//Apple Inc.//iPhone OS 17.4//EN",
  "N:Book Club",
  "FN:Book Club",
  "X-ADDRESSBOOKSERVER-KIND:group",
  "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:5B9E0F3A-1C2D-4E5F-8A9B-0C1D2E3F4A5B",
  "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:0D8C3B2A-7F6E-4D5C-9B8A-1F2E3D4C5B6A",
  "REV:2024-03-14T09:30:00Z",
  "UID:9E6B7C8D-0A1B-4C2D-8E3F-4A5B6C7D8E9F",
  "END:VCARD"
);

/** A vCard 4.0 card of the RFC 6350 properties the subset maps, and two it keeps as they are. */
export const VCARD_4 = vcf(
  "BEGIN:VCARD",
  "VERSION:4.0",
  "UID:urn:uuid:4f1e2d3c-0000-4000-8000-000000000004",
  "KIND:individual",
  "FN:Anna-Lena Müller",
  "N:Müller;Anna-Lena;;;",
  "NICKNAME;TYPE=home:Anni",
  "EMAIL;TYPE=work;PREF=1;LABEL=Büro:anna@example.com",
  "EMAIL;TYPE=home:anna@example.org",
  "TEL;TYPE=cell,text;PREF=2:+49 30 1234",
  'ADR;TYPE=work;LABEL="Hauptstraße 5^nBerlin":;;Hauptstraße 5;Berlin;;10115;Germany',
  "ORG;SORT-AS=Beispiel:Beispiel GmbH;Vertrieb",
  "TITLE:Leiterin",
  "ROLE:Sales",
  "BDAY:19900228",
  "ANNIVERSARY:20200601T100000Z",
  "DEATHDATE:--0412",
  String.raw`NOTE:Met at the fair\; likes tea\, not coffee.`,
  "PHOTO;MEDIATYPE=image/png:https://example.com/anna.png",
  "URL;TYPE=work:https://example.com/anna",
  "CATEGORIES:customer,Berlin",
  "GENDER:F",
  "X-CUSTOM;VALUE=text:keep\\, me",
  "REV:20260203T040506Z",
  "END:VCARD"
);
