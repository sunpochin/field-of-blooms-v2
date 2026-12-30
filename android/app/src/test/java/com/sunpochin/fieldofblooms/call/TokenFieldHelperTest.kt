// 檔案用途：驗證通話密碼欄位貼上時的空白與換行正規化行為，避免空剪貼簿或尾端換行造成設定錯誤。
// 所在層：android/app 單元測試；對應 MainActivity.kt 的家人設定密碼欄位輔助函式。
// 主要關聯：MainActivity.kt。

package com.sunpochin.fieldofblooms.call

import org.junit.Assert.assertEquals
import org.junit.Test

class TokenFieldHelperTest {

    @Test
    fun trimsWhitespaceAndTrailingNewlines() {
        assertEquals("abc123def456", normalizePastedToken("  abc123def456\r\n"))
        assertEquals("tok_99", normalizePastedToken("\ntok_99\t "))
    }

    @Test
    fun returnsEmptyForNullOrBlankClipboard() {
        assertEquals("", normalizePastedToken(null))
        assertEquals("", normalizePastedToken(""))
        assertEquals("", normalizePastedToken("   \n\t  "))
    }
}
