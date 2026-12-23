-- 音樂懷舊題（2026-07-06）：音樂是懷舊照護中最強的情感鑰匙。
-- 選曲對象：喜愛經典國語與英文懷舊金曲的長輩——
-- 群星會年代的國語老歌為主，加英文老歌呼應她的英文老師身分。
-- 連結用 YouTube 搜尋頁（影片會下架，搜尋永遠有效），已 percent-encode 確保 LINE 正確斷鏈。
-- TTS 唸稿會自動略過 URL（src/voice/tts.ts stripForSpeech）。

INSERT INTO prompts (category, text_zh, follow_up_zh) VALUES
('music', '今天想放一首老歌給妳聽 🎵《綠島小夜曲》
https://www.youtube.com/results?search_query=%E7%B6%A0%E5%B3%B6%E5%B0%8F%E5%A4%9C%E6%9B%B2%20%E7%B4%AB%E8%96%87
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《意難忘》
https://www.youtube.com/results?search_query=%E6%84%8F%E9%9B%A3%E5%BF%98%20%E7%BE%8E%E9%BB%9B
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《月亮代表我的心》
https://www.youtube.com/results?search_query=%E6%9C%88%E4%BA%AE%E4%BB%A3%E8%A1%A8%E6%88%91%E7%9A%84%E5%BF%83%20%E9%84%A7%E9%BA%97%E5%90%9B
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《甜蜜蜜》
https://www.youtube.com/results?search_query=%E7%94%9C%E8%9C%9C%E8%9C%9C%20%E9%84%A7%E9%BA%97%E5%90%9B
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《何日君再來》
https://www.youtube.com/results?search_query=%E4%BD%95%E6%97%A5%E5%90%9B%E5%86%8D%E4%BE%86%20%E9%84%A7%E9%BA%97%E5%90%9B
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《夜來香》
https://www.youtube.com/results?search_query=%E5%A4%9C%E4%BE%86%E9%A6%99%20%E6%9D%8E%E9%A6%99%E8%98%AD
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《情人的眼淚》
https://www.youtube.com/results?search_query=%E6%83%85%E4%BA%BA%E7%9A%84%E7%9C%BC%E6%B7%9A%20%E5%A7%9A%E8%8E%89
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《小城故事》
https://www.youtube.com/results?search_query=%E5%B0%8F%E5%9F%8E%E6%95%85%E4%BA%8B%20%E9%84%A7%E9%BA%97%E5%90%9B
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《Moon River》
https://www.youtube.com/results?search_query=Moon%20River%20Andy%20Williams
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《Edelweiss》
https://www.youtube.com/results?search_query=Edelweiss%20The%20Sound%20of%20Music
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《You Are My Sunshine》
https://www.youtube.com/results?search_query=You%20Are%20My%20Sunshine%20old%20song
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？'),
('music', '今天想放一首老歌給妳聽 🎵《Que Sera Sera》
https://www.youtube.com/results?search_query=Que%20Sera%20Sera%20Doris%20Day
點進去按第一個影片就能聽。妳年輕時聽過這首嗎？在哪裡聽的？用語音說就可以了 🎤', '這首歌讓妳想起什麼？那時候身邊是誰？')
;

-- 教學題補充：對退休老師而言，「教看護英文」比「教中文」更有角色感
INSERT INTO prompts (category, text_zh, follow_up_zh) VALUES
('teach', '今天想教看護一句簡單的英文嗎？妳以前教英文的時候，第一課都教什麼？用語音說就可以了 🎤', '那妳覺得看護學得會嗎？要不要再教一句？'),
('teach', '「早安」的英文怎麼說？想想看怎麼教看護說得標準——先用語音教我一次 🎤', '老師教得真好，還有哪句日常英文適合教她？');
