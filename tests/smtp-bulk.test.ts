import { describe, expect, it } from "vitest";
import { cleanPassword, parseCsv, rowsFromCsv } from "@/lib/smtp-bulk";

describe("bulk mailbox CSV", () => {
  it("parses quoted fields and CRLF", () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n1,2,3\r\n')).toEqual([
      ["a", "b,c", 'd "e"'],
      ["1", "2", "3"],
    ]);
  });

  it("prefers the app password column over the account password", () => {
    const csv = "Email,Password,App Password,SMTP Host,SMTP Port\nMark@x.org,Secret1,abcd efgh ijkl mnop,smtp.gmail.com,465\n";
    const { rows, error } = rowsFromCsv(csv);
    expect(error).toBeUndefined();
    expect(rows).toEqual([
      { email: "mark@x.org", password: "abcd efgh ijkl mnop", username: undefined, smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: undefined, imapPort: undefined },
    ]);
  });

  it("skips rows without email or password and reports missing columns", () => {
    expect(rowsFromCsv("email,app_password\nbad,xx\na@b.co,\nc@d.co,pw\n").rows.map((r) => r.email)).toEqual(["c@d.co"]);
    expect(rowsFromCsv("name,phone\nx,1\n").error).toMatch(/email column/);
  });

  it("strips spaces only from Google app passwords", () => {
    expect(cleanPassword("abcd efgh ijkl mnop")).toBe("abcdefghijklmnop");
    expect(cleanPassword("my pass 1")).toBe("my pass 1");
  });
});
