from fastapi import APIRouter

from . import oauth, personal, protocol

router = APIRouter()
for part in (protocol, oauth, personal):
    router.include_router(part.router)
