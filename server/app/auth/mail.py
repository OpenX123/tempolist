"""用标准库发信。同步函数，调用方放进线程。"""
import smtplib
import ssl
from email.message import EmailMessage
from urllib.parse import unquote, urlsplit

from ..core.config import Settings


def send_mail(settings: Settings, to: str, subject: str, body: str):
    url = urlsplit(settings.smtp_url)
    message = EmailMessage()
    message["From"], message["To"], message["Subject"] = settings.smtp_from or unquote(url.username or ""), to, subject
    message.set_content(body)
    tls = ssl.create_default_context()
    client = (smtplib.SMTP_SSL(url.hostname, url.port or 465, timeout=15, context=tls) if url.scheme == "smtps"
              else smtplib.SMTP(url.hostname, url.port or 587, timeout=15))
    with client:
        client.ehlo()
        # 有口令时必须加密，服务器不支持就报错，不退回明文。
        if url.scheme != "smtps" and (url.username or client.has_extn("starttls")):
            client.starttls(context=tls)
        if url.username:
            client.login(unquote(url.username), unquote(url.password or ""))
        client.send_message(message)
