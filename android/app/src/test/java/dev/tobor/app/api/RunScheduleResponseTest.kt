package dev.tobor.app.api

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RunScheduleResponseTest {
    @Test fun parsesRunResponse() {
        val raw = """{"id":"s1234abcd","run":{"fireAt":1700000000000,"conversationId":1,"status":"running"}}"""
        val r = toborJson.decodeFromString(RunScheduleResponse.serializer(), raw)
        assertEquals("s1234abcd", r.id)
        assertEquals(1700000000000L, r.run.fireAt)
        assertEquals(1L, r.run.conversationId)
        assertNull(r.run.submissionId)
        assertEquals("running", r.run.status)
        assertNull(r.run.notice)
    }

    @Test fun parsesRunResponseWithSubmissionAndNotice() {
        val raw = """{"id":"s1","run":{"fireAt":5,"conversationId":2,"submissionId":9,"status":"failed","notice":"boom","extra":1}}"""
        val r = toborJson.decodeFromString(RunScheduleResponse.serializer(), raw)
        assertEquals(ScheduleRun(5, 2, 9, "failed", "boom"), r.run)
    }
}
