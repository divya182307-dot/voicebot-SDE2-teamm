
from threading import RLock

from app.sessions import (
    Session,
    SessionState,
    transition_session,
    expire_if_needed,
)


class InMemorySessionRepository:

    def __init__(self):
        self.sessions: dict[str, Session] = {}
        self._lock = RLock()

    def create(self) -> Session:
        with self._lock:
            session = Session()
            self.sessions[session.id] = session
            return session

    def get(self, session_id: str) -> Session | None:
        with self._lock:
            session = self.sessions.get(session_id)

            if session is not None:
                expire_if_needed(session)

            return session

    def update_state(
        self,
        session_id: str,
        new_state: SessionState
    ) -> Session:

        with self._lock:
            session = self.get(session_id)

            if session is None:
                raise KeyError("Session not found")

            transition_session(session, new_state)

            return session

    def list_all(self) -> list[Session]:
        with self._lock:
            return [
                expire_if_needed(session)
                for session in self.sessions.values()
            ]

    def delete(self, session_id: str) -> bool:
        with self._lock:
            return self.sessions.pop(session_id, None) is not None


# Shared in-memory repository
session_repository = InMemorySessionRepository()
