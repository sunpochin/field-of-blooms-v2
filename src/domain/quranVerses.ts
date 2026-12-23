// 檔案用途：維護《古蘭經》日常安定經文庫，供隨機抽選後交由模型做白話陪伴解讀。
// 所在層：src/domain；固定經文庫，避免模型自行引用法律或審判等不適宜長輩的章節。
// 主要關聯：src/domain/chat.ts (pickRandomQuranVerse, generateQuranReply) 與 src/gemini/prompt.ts。

// 《古蘭經》經文陪伴的經文庫。
// Phase 1 只收錄「日常安定」分層，避免隨機抽取時跳到病痛／死亡等情緒落差較大的經文；
// illness／death 分層與依對話內容改判（例如媽媽提到「怕死」）留待 Phase 2 再疊加。
export interface QuranVerse {
  id: string
  reference: string
  verseZh: string
  verseId: string
  theme: string
  guidance: string
}

export const QURAN_DAILY_VERSES: QuranVerse[] = [
  {
    id: "93-3",
    reference: "《古蘭經》93:3–5〈晨光章〉",
    theme: "not_abandoned",
    verseZh:
      "你的主沒有離棄你，也沒有厭棄你；未來的日子會比現在更安穩，祂終究會把平靜與恩惠賜給你，讓你心裡感到寬慰。",
    verseId:
      "Tuhanmu tidak meninggalkan engkau dan tidak pula membencimu. Dan sungguh, akhirat itu lebih baik bagimu daripada permulaan. Dan sungguh, kelak Tuhanmu pasti memberikan karunia-Nya kepadamu, sehingga engkau menjadi puas.",
    guidance: "用來安慰害怕老了、生病後被家人或世界丟下的人。不要解釋成真主保證疾病會痊癒。"
  },
  {
    id: "94-5-6",
    reference: "《古蘭經》94:5–6〈舒展章〉",
    theme: "ease_with_hardship",
    verseZh:
      "困難之中，確實也伴隨著容易與出路；真的，每一段辛苦之中，都同時伴隨著寬舒與喘息的空間。",
    verseId:
      "Karena sesungguhnya sesudah kesulitan itu ada kemudahan. Sesungguhnya sesudah kesulitan itu ada kemudahan.",
    guidance: "強調辛苦不是人生的全部，但不要說忍耐後一定會得到特定回報。"
  },
  {
    id: "2-186",
    reference: "《古蘭經》2:186〈黃牛章〉",
    theme: "near_and_listening",
    verseZh:
      "當我的僕人問起我時，我確是臨近的；祈求的人呼喚我時，我聽見並回應他的祈求，願人們也能心懷安穩、走向正途。",
    verseId:
      "Dan apabila hamba-hamba-Ku bertanya kepadamu tentang Aku, maka sesungguhnya Aku dekat. Aku kabulkan permohonan orang yang berdoa apabila dia berdoa kepada-Ku.",
    guidance: "重點放在呼喚有人聽見，不要保證祈禱後事情一定照人的願望發生。"
  },
  {
    id: "20-46",
    reference: "《古蘭經》20:46〈塔哈章〉",
    theme: "heard_and_seen",
    verseZh:
      "不要害怕，我確與你們同在；無論你們走到哪裡，我都在旁聽見你們的聲音，也看見你們的處境。",
    verseId:
      "Dia berfirman: Janganlah kamu berdua khawatir, sesungguhnya Aku bersama kamu berdua, Aku mendengar dan melihat.",
    guidance: "可以承認她仍然會怕，不要把「不要害怕」解釋成害怕是不對的。"
  },
  {
    id: "50-16",
    reference: "《古蘭經》50:16〈戛弗章〉",
    theme: "inner_thoughts_known",
    verseZh:
      "我們創造了人，也知道人心裡悄悄浮現的每個念頭；我們比他自己的頸動脈還更貼近他，了解他沒說出口的感受。",
    verseId:
      "Dan sungguh, Kami telah menciptakan manusia dan mengetahui apa yang dibisikkan oleh hatinya, dan Kami lebih dekat kepadanya daripada urat lehernya.",
    guidance: "解釋成連沒有說出口的害怕也有人理解，不要寫成真主監視她。"
  },
  {
    id: "57-4",
    reference: "《古蘭經》57:4〈鐵章〉",
    theme: "never_alone",
    verseZh:
      "無論你們在哪裡，無論是在白天或安靜的夜晚，祂都與你們同在；你們所經歷的一切，祂都深深知道。",
    verseId:
      "Dia bersama kamu di mana saja kamu berada. Dan Allah Maha Melihat apa yang kamu kerjakan.",
    guidance: "適合談住院、獨處與夜間害怕，重點是陪伴，而不是監督行為。"
  },
  {
    id: "13-28",
    reference: "《古蘭經》13:28〈雷霆章〉",
    theme: "calm_heart",
    verseZh:
      "那些心懷信賴的人，在記念真主時，他們的心會慢慢安定下來；確實，在靜心記念之中，人的心就能得到平靜與安穩。",
    verseId:
      "Orang-orang yang beriman dan hati mereka menjadi tenteram dengan mengingat Allah. Ingatlah, hanya dengan mengingat Allah hati menjadi tenteram.",
    guidance: "不要說心沒有平靜就是信仰不夠，可以搭配慢慢呼吸或安靜坐一會兒。"
  },
  {
    id: "48-4",
    reference: "《古蘭經》48:4〈勝利章〉",
    theme: "tranquility",
    verseZh: "祂把一份溫柔的安定降進人的心裡，使人在不安與紛擾之中，心裡仍能多一分踏實與平靜。",
    verseId:
      "Dialah yang telah menurunkan ketenangan ke dalam hati orang-orang mukmin untuk menambah keimanan atas keimanan mereka yang telah ada.",
    guidance: "把安定形容成慢慢降下來，而不是要求她自己努力壓住焦慮。"
  }
]

// 隨機抽選一則日常安定經文
export const pickRandomQuranVerse = (): QuranVerse => {
  const index = Math.floor(Math.random() * QURAN_DAILY_VERSES.length)
  return QURAN_DAILY_VERSES[index]!
}
