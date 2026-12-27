package io.github.openx123.tempolist

import org.junit.Assert.*
import org.junit.Test

class UpdatesTest {
  private val old = ApkIdentity("app", 1000, "0.1.0", setOf("release"))
  private val next = old.copy(code = 1001, version = "0.1.1")
  private fun accepts(apk: ApkIdentity, arch: String = "arm64-v8a") = matchesUpdate(old, apk, 1001, "0.1.1", setOf(arch))
  @Test fun valid() = assertTrue(accepts(next))
  @Test fun rejectWrongPackage() = assertFalse(accepts(next.copy(pkg = "other")))
  @Test fun rejectWrongAbi() = assertFalse(accepts(next, "x86_64"))
  @Test fun rejectWrongSigner() = assertFalse(accepts(next.copy(signers = setOf("debug"))))
  @Test fun rejectWrongVersion() = assertFalse(accepts(next.copy(version = "0.1.2")))
  @Test fun rejectReplay() = assertFalse(matchesUpdate(old, old, old.code, old.version, setOf("arm64-v8a")))
}
