# The smtp suite's Python smtplib checks (src/smtp/smtp.ts runs this file with `python3 -I`): each drives
# the local mail bridge, or the staging mail host, with the standard library's client over implicit
# TLS, trusting only the given CA file, and prints one JSON line {"id", "error"} per check, error null
# when it passed. The configuration (host, port, CA file, Users, the outside recipient, the run's
# subject tag) is read as JSON from stdin.
import json
import smtplib
import ssl
import sys
from email.message import EmailMessage

config = json.load(sys.stdin)
primary = config["primary"]
secondary = config["secondary"]


def connect():
    context = ssl.create_default_context(cafile=config["ca"])
    return smtplib.SMTP_SSL(config["host"], config["port"], context=context, timeout=60)


def message(subject):
    msg = EmailMessage()
    msg["From"] = f"Primary <{primary['address']}>"
    msg["To"] = secondary["address"]
    msg["Subject"] = f"{config['run']} {subject}"
    msg.set_content(f"Sent by Python smtplib: {subject}.")
    return msg


def send_message():
    # SMTP_SSL, login (smtplib picks PLAIN from the EHLO list), send_message.
    with connect() as smtp:
        smtp.login(primary["address"], primary["password"])
        refused = smtp.send_message(message("send_message"))
        assert refused == {}, f"recipients refused: {refused}"


def auth_login():
    # Only LOGIN offered to smtplib's login, as for clients that prefer it.
    with connect() as smtp:
        smtp.ehlo()
        smtp.esmtp_features["auth"] = "LOGIN"
        smtp.login(primary["address"], primary["password"])
        smtp.send_message(message("AUTH LOGIN"))


def dsn_parameters():
    # BODY, RET and ENVID on MAIL, and the lowercase size= sendmail adds itself once SIZE is
    # advertised; NOTIFY and ORCPT on RCPT (RFC 1870, 6152, 3461).
    raw = message("DSN parameters").as_bytes()
    with connect() as smtp:
        smtp.login(primary["address"], primary["password"])
        refused = smtp.sendmail(
            primary["address"],
            [secondary["address"]],
            raw,
            mail_options=["BODY=8BITMIME", "RET=FULL", "ENVID=smtplib-1"],
            rcpt_options=["NOTIFY=SUCCESS,FAILURE,DELAY", f"ORCPT=rfc822;{secondary['address']}"],
        )
        assert refused == {}, f"recipients refused: {refused}"


def size_refused():
    # A declared SIZE over the advertised one is refused at MAIL with 552 (RFC 1870 §6). mail()
    # rather than sendmail(), which would add a size= of its own.
    with connect() as smtp:
        smtp.login(primary["address"], primary["password"])
        advertised = int(smtp.esmtp_features["size"])
        code, _ = smtp.mail(primary["address"], [f"SIZE={advertised + 1}"])
        assert code == 552, f"refused with {code}, not 552"


def sandbox_refused():
    # A recipient outside the outbound sandbox is refused at RCPT with 550.
    with connect() as smtp:
        smtp.login(primary["address"], primary["password"])
        try:
            smtp.sendmail(primary["address"], [config["outside"]], message("sandbox").as_bytes())
        except smtplib.SMTPRecipientsRefused as error:
            code = error.recipients[config["outside"]][0]
            assert code == 550, f"refused with {code}, not 550"
            return
        raise AssertionError("a recipient outside the sandbox was accepted")


def null_path():
    # sendmail with an empty sender sends MAIL FROM:<>, as an MDN does.
    with connect() as smtp:
        smtp.login(primary["address"], primary["password"])
        refused = smtp.sendmail("", [secondary["address"]], message("null reverse path").as_bytes())
        assert refused == {}, f"recipients refused: {refused}"


def bad_password():
    with connect() as smtp:
        try:
            smtp.login(primary["address"], "not-the-password")
        except smtplib.SMTPAuthenticationError as error:
            assert error.smtp_code == 535, f"refused with {error.smtp_code}, not 535"
            return
        raise AssertionError("a wrong password was accepted")


CHECKS = {
    "smtplib/send-message": send_message,
    "smtplib/auth-login": auth_login,
    "smtplib/dsn-parameters": dsn_parameters,
    "smtplib/size-refused": size_refused,
    "smtplib/sandbox-refused": sandbox_refused,
    "smtplib/null-path": null_path,
    "smtplib/bad-password": bad_password,
}

for check_id, check in CHECKS.items():
    try:
        check()
        error = None
    except Exception as failure:  # noqa: BLE001 -- every failure is the check's result
        error = f"{type(failure).__name__}: {failure}"
    print(json.dumps({"id": check_id, "error": error}), flush=True)
