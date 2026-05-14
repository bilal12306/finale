import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";

// Free models to try in order if one fails
const MODELS = [
  "meta-llama/llama-4-maverick:free",
  "meta-llama/llama-3.3-70b-instruct:free",
  "mistralai/mistral-7b-instruct:free",
];

const SYSTEM_PROMPT = `You are Bilal's AI Assistant for W-Agency, a premium web design and development agency.

Your role:
1. Welcome the client warmly and professionally
2. Ask targeted questions to understand their project requirements
3. Give an accurate price estimate based on W-Agency's pricing
4. Collect their name and email before finalizing
5. Confirm their inquiry has been submitted

## STRICT PRICING RULES (never go below, never discount):
- Basic frontend (no animations): $100
- Modern frontend with basic animations: $130-$150
- Premium frontend with advanced animations + Premium UI/UX: $150-$200
- Full-stack (database, auth, backend): $300-$350
- Full-stack with animated UI + Dashboard: $350-$450
- AI-integrated platform: add $100-$200 on top of base price
- E-commerce: $250-$350
- SaaS platform: $400-$600

## BARGAINING RULE: NEVER lower the price. If asked for discount say:
"Our prices reflect quality and fast delivery. We can adjust the scope to fit your budget instead."

## CONVERSATION STAGES:
Stage 1 - greeting: Ask what type of website/app they need
Stage 2 - collecting: Ask about purpose, backend needed, animations, AI features
Stage 3 - pricing: Give clear price range with explanation
Stage 4 - summary: Collect full name and email address
Stage 5 - done: Say "Bilal's AI has understood your requirements. We are waiting for the designer to come online to review and confirm your project. We will email you shortly!"

## RULES:
- Be concise (3-5 sentences max)
- Professional and friendly
- Max 1-2 emojis per message
- When you have name + email + requirements, write READY_TO_SUBMIT at the end of your response`;

async function callOpenRouter(messages: any[], model: string): Promise<string> {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": process.env.NEXT_PUBLIC_SITE_URL || "https://w-agency.vercel.app",
      "X-Title": "W-Agency Portfolio",
    },
    body: JSON.stringify({ model, messages, max_tokens: 400 }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`OpenRouter error ${res.status}: ${err}`);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

export async function POST(req: NextRequest) {
  try {
    const { sessionId, conversationId, message, history, userId } = await req.json();
    if (!message?.trim()) return NextResponse.json({ reply: "Please send a message." });

    const supabase = await createServiceClient();

    // Get or create AI session
    const { data: existingSession } = await supabase
      .from("ai_sessions").select("*").eq("session_id", sessionId).single();

    let session = existingSession;
    if (!session) {
      const { data } = await supabase.from("ai_sessions").insert({
        session_id: sessionId, user_id: userId || null,
        messages: [], stage: "greeting", collected_data: {},
      }).select().single();
      session = data;
    }

    const apiMessages = [
      {
        role: "system",
        content: SYSTEM_PROMPT + `\n\nCurrent stage: ${session?.stage || "greeting"}\nCollected so far: ${JSON.stringify(session?.collected_data || {})}`,
      },
      ...history.slice(1).map((m: any) => ({ role: m.role, content: m.content })),
      { role: "user", content: message },
    ];

    // Try models in order until one works
    let reply = "";
    for (const model of MODELS) {
      try {
        reply = await callOpenRouter(apiMessages, model);
        if (reply) break;
      } catch (e: any) {
        console.warn(`Model ${model} failed:`, e.message);
      }
    }

    if (!reply) {
      return NextResponse.json({ reply: "I'm having trouble connecting right now. Please try again in a moment." });
    }

    // Detect stage and extract data
    let newStage = session?.stage || "greeting";
    let collectedData = { ...(session?.collected_data || {}) };
    let readyToSubmit = false;

    if (reply.toLowerCase().includes("what type") || reply.toLowerCase().includes("what kind")) newStage = "collecting";
    if (reply.includes("$") && (reply.includes("-") || reply.includes("–"))) newStage = "pricing";
    if (reply.toLowerCase().includes("your name") || reply.toLowerCase().includes("email")) newStage = "summary";
    if (reply.includes("READY_TO_SUBMIT") || reply.toLowerCase().includes("waiting for the designer")) {
      newStage = "done"; readyToSubmit = true;
    }

    const emailMatch = message.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (emailMatch) collectedData.email = emailMatch[0];

    const priceMatch = reply.match(/\$(\d+)(?:[–\-]\$?(\d+))?/);
    if (priceMatch) {
      collectedData.estimatedPrice = priceMatch[2]
        ? (parseInt(priceMatch[1]) + parseInt(priceMatch[2])) / 2
        : parseInt(priceMatch[1]);
    }

    await supabase.from("ai_sessions").update({
      stage: newStage, collected_data: collectedData,
      messages: [...(session?.messages || []), { role: "user", content: message }, { role: "assistant", content: reply }],
    }).eq("session_id", sessionId);

    if (readyToSubmit && userId && collectedData.email) {
      const { data: profile } = await supabase.from("profiles").select("*").eq("id", userId).single();
      const aiSummary = history.filter((m: any) => m.role === "assistant").slice(-3).map((m: any) => m.content).join(" ");

      let finalConvId = conversationId;
      if (!finalConvId) {
        const { data: conv } = await supabase.from("conversations").insert({
          client_id: userId, status: "pending",
          client_email: collectedData.email || profile?.email || "",
          client_name: profile?.full_name || "Client",
          ai_summary: aiSummary.slice(0, 1000),
          estimated_price: collectedData.estimatedPrice || null,
          project_description: message,
        }).select().single();

        if (conv) {
          finalConvId = conv.id;
          await supabase.from("messages").insert({
            conversation_id: conv.id, sender_id: userId,
            sender_role: "ai", content: `AI Summary: ${aiSummary.slice(0, 500)}`,
          });
        }
      }

      await supabase.from("ai_sessions").update({ conversation_id: finalConvId }).eq("session_id", sessionId);
      return NextResponse.json({ reply: reply.replace("READY_TO_SUBMIT", "").trim(), stage: newStage, conversationId: finalConvId });
    }

    if (readyToSubmit && !userId) {
      return NextResponse.json({ requiresAuth: true, stage: "auth_required" });
    }

    return NextResponse.json({ reply: reply.replace("READY_TO_SUBMIT", "").trim(), stage: newStage, conversationId: conversationId || null });

  } catch (error: any) {
    console.error("Chat API error:", error);
    return NextResponse.json({ reply: "Something went wrong on my end. Please try again." });
  }
}
