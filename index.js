const fs = require('fs');
try {
  const envContent = fs.readFileSync('.env', 'utf8');
  envContent.split('\n').forEach(line => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match) {
      const key = match[1];
      let value = match[2] || '';
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  });
} catch (e) {
  console.log("Aviso: arquivo .env não encontrado.");
}

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
const { OpenAI } = require('openai');
const { menu, systemPrompt } = require('./prompt');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

// Armazena o histórico das conversas em memória (para produção idealmente num Redis ou BD)
const conversations = {};

async function sendWhatsAppMessage(chatId, text) {
  try {
    const limpo = chatId.split('@')[0];
    await axios.post(`${process.env.UAZAPI_URL}/send/text`, {
      number: limpo,
      text: text
    }, {
      headers: {
        'Content-Type': 'application/json',
        'token': process.env.UAZAPI_TOKEN
      }
    });
  } catch (error) {
    console.error("Erro ao enviar mensagem UAZAPI:", error?.response?.data || error.message);
  }
}

async function sendWhatsAppMedia(chatId, base64Data, caption) {
  try {
    const limpo = chatId.split('@')[0];
    await axios.post(`${process.env.UAZAPI_URL}/send/media`, {
      number: limpo,
      type: "image",
      file: base64Data,
      text: caption
    }, {
      headers: {
        'Content-Type': 'application/json',
        'token': process.env.UAZAPI_TOKEN
      }
    });
  } catch (error) {
    console.error("Erro ao enviar mídia UAZAPI:", error?.response?.data || error.message);
  }
}

const toolFinalizarPedido = {
  type: "function",
  function: {
    name: "finalizar_pedido",
    description: "Registra o pedido final no sistema quando todos os dados foram coletados.",
    parameters: {
      type: "object",
      properties: {
        customer_name: { type: "string", description: "Nome do cliente" },
        delivery_type: { type: "string", description: "Tipo de entrega: 'DELIVERY' ou 'PICKUP' (Retirada)" },
        delivery_address: { type: "string", description: "Endereço completo de entrega. Vazio se for Retirada." },
        payment_method: { type: "string", description: "Forma de pagamento: 'PIX', 'DINHEIRO', 'CARTAO'" },
        payment_change: { type: "number", description: "Troco para quanto? Retorne 0 se não precisar de troco." },
        total: { type: "number", description: "Valor total do pedido numérico" },
        items: {
          type: "array",
          description: "Lista de lanches pedidos",
          items: {
            type: "object",
            properties: {
              burger_name: { type: "string", description: "Nome completo do lanche (incluindo se tem sem salada, etc)" },
              quantity: { type: "number", description: "Quantidade" },
              unit_price: { type: "number", description: "Preço unitário numérico" }
            },
            required: ["burger_name", "quantity", "unit_price"]
          }
        }
      },
      required: ["customer_name", "delivery_type", "payment_method", "total", "items"]
    }
  }
};

const toolEnviarCardapio = {
  type: "function",
  function: {
    name: "enviar_foto_cardapio",
    description: "Envia a foto do cardápio para o cliente no WhatsApp. Chame esta função se o cliente pedir para ver o cardápio, menu, ou perguntar quais são as opções.",
    parameters: {
      type: "object",
      properties: {}
    }
  }
};

function formatPhoneNumber(phone) {
  let cleaned = phone.replace(/\D/g, '');
  if (cleaned.startsWith('55') && (cleaned.length === 12 || cleaned.length === 13)) {
    cleaned = cleaned.substring(2);
  }
  
  if (cleaned.length === 11) {
    return `(${cleaned.substring(0, 2)}) ${cleaned.substring(2, 7)}-${cleaned.substring(7)}`;
  } else if (cleaned.length === 10) {
    return `(${cleaned.substring(0, 2)}) ${cleaned.substring(2, 6)}-${cleaned.substring(6)}`;
  }
  return phone;
}

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.post('/webhook', async (req, res) => {
  res.status(200).send('OK'); // Responder rápido pro Webhook não dar timeout
  
  const body = req.body;
  console.log("📩 Webhook recebido:", JSON.stringify(body, null, 2));

  const msgData = body.message || body;
  const chatId = msgData.chatid || msgData.remoteJid || msgData.chatId;
  const fromMe = msgData.fromMe === true;

  let userText = typeof msgData.text === 'string' ? msgData.text : 
                 typeof msgData.content === 'string' ? msgData.content : 
                 typeof msgData.body === 'string' ? msgData.body : "";

  const isMedia = msgData.type === 'media' || msgData.mediaType === 'image' || msgData.mediaType === 'audio' || msgData.mediaType === 'document' || msgData.mediaType === 'video';

  if (!chatId || fromMe || (!userText && !isMedia)) {
    console.log("⚠️ Ignorando mensagem: Sem conteúdo ou é do próprio bot.");
    return;
  }

  let mediaPart = null;
  if (isMedia) {
    const messageId = msgData.messageid || msgData.id;
    try {
      console.log(`Baixando mídia ${messageId}...`);
      const mediaResponse = await axios.post(`${process.env.UAZAPI_URL}/message/download`, {
        id: messageId,
        return_base64: true,
        return_link: false,
        generate_mp3: true
      }, {
        headers: { 'token': process.env.UAZAPI_TOKEN }
      });

      if (mediaResponse.data && mediaResponse.data.base64Data) {
        mediaPart = {
          data: mediaResponse.data.base64Data,
          mimeType: mediaResponse.data.mimetype || "image/jpeg"
        };
        console.log("✅ Mídia baixada com sucesso!");
      }
    } catch (e) {
      console.error("❌ Erro ao baixar mídia:", e?.response?.data || e.message);
    }
  }

  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY.includes('COLOQUE_AQUI')) {
    console.log("❌ ERRO: OpenAI API Key não configurada no arquivo .env!");
    return;
  }

  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  if (!conversations[chatId]) {
    conversations[chatId] = [
      { role: "system", content: systemPrompt },
      { role: "assistant", content: "Olá! Bem-vindo ao Empório Burguer. Como posso ajudar você hoje? 🍔" }
    ];
  }

  let userContent;
  if (mediaPart) {
    userContent = [];
    if (userText) {
      userContent.push({ type: "text", text: userText });
    } else {
      userContent.push({ type: "text", text: "Analise a mídia que acabei de enviar." });
    }
    userContent.push({ type: "image_url", image_url: { url: `data:${mediaPart.mimeType};base64,${mediaPart.data}` } });
  } else {
    userContent = userText;
  }

  conversations[chatId].push({ role: "user", content: userContent });

  try {
    let response;
    try {
      response = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: conversations[chatId],
        tools: [toolFinalizarPedido, toolEnviarCardapio]
      });
    } catch (e) {
      if (e.status === 429) {
        console.log("⚠️ Limite de requisições atingido. Aguardando 15 segundos antes de tentar novamente...");
        await sendWhatsAppMessage(chatId, "⏳ Estou processando sua mensagem, só um instante...");
        await new Promise(resolve => setTimeout(resolve, 15000));
        response = await openai.chat.completions.create({
          model: "gpt-4o",
          messages: conversations[chatId],
          tools: [toolFinalizarPedido, toolEnviarCardapio]
        });
      } else {
        throw e;
      }
    }

    const responseMessage = response.choices[0].message;
    const aiMessage = responseMessage.content;
    const toolCalls = responseMessage.tool_calls;

    conversations[chatId].push(responseMessage);

    if (toolCalls && toolCalls.length > 0) {
      for (const toolCall of toolCalls) {
        if (toolCall.function.name === "enviar_foto_cardapio") {
          console.log("🤖 OpenAI decidiu enviar a foto do cardápio.");
          try {
            const imageBuffer = fs.readFileSync('cardapio.jpg');
            const base64Prefix = "data:image/jpeg;base64," + imageBuffer.toString('base64');
            
            await sendWhatsAppMedia(chatId, base64Prefix, "Aqui está o nosso cardápio! 🍔 Fique à vontade para escolher e me diga o que vai querer.");
            
            conversations[chatId].push({ role: "tool", tool_call_id: toolCall.id, name: toolCall.function.name, content: "Foto do cardápio enviada com sucesso." });
          } catch (err) {
            console.error("❌ Erro ao ler cardapio.jpg:", err.message);
            await sendWhatsAppMessage(chatId, "Desculpe, não consegui carregar a foto do cardápio no momento. Mas temos deliciosos Burguers! O que deseja?");
            conversations[chatId].push({ role: "tool", tool_call_id: toolCall.id, name: toolCall.function.name, content: "Erro ao enviar cardápio." });
          }
        }
        else if (toolCall.function.name === "finalizar_pedido") {
          const args = JSON.parse(toolCall.function.arguments);
          console.log("🤖 OpenAI fechou o pedido:", args);

          const tipoEntregaConvertido = args.delivery_type === "DELIVERY" ? "WHATSAPP:DELIVERY" : "WHATSAPP:BALCAO";
          
          let finalTotal = args.total;
          const itemsSum = (args.items || []).reduce((acc, item) => acc + (item.unit_price * item.quantity), 0);
          if (args.delivery_type === "DELIVERY" && Math.abs(finalTotal - itemsSum) < 0.01) {
            finalTotal += 5.00;
          }

          const { data: orderData, error: orderError } = await supabase
            .from('orders')
            .insert([{
              customer_name: args.customer_name || "Cliente WhatsApp",
              customer_phone: formatPhoneNumber(chatId),
              delivery_type: tipoEntregaConvertido,
              delivery_address: args.delivery_address || null,
              payment_method: args.payment_method || "DINHEIRO",
              payment_change: args.payment_change || null,
              total: finalTotal,
              status: 'PENDENTE',
              confirmation_code: Math.floor(1000 + Math.random() * 9000).toString()
            }])
            .select()
            .single();

          if (orderError) {
            console.error("Erro ao salvar no Supabase:", orderError);
            await sendWhatsAppMessage(chatId, "Desculpe, tivemos um erro no sistema ao salvar seu pedido. Pode aguardar um momento?");
            conversations[chatId].push({ role: "tool", tool_call_id: toolCall.id, name: toolCall.function.name, content: "Erro ao salvar o pedido." });
          } else {
            if (args.items && args.items.length > 0) {
              const itemsToInsert = args.items.map(item => ({
                order_id: orderData.id,
                burger_id: "whatsapp-custom",
                burger_name: item.burger_name,
                size: "M",
                quantity: item.quantity,
                unit_price: item.unit_price
              }));
              await supabase.from('order_items').insert(itemsToInsert);
            }
            
            await sendWhatsAppMessage(chatId, "✅ *Pedido confirmado e enviado para a cozinha!*\nLogo mais ele estará pronto. Agradecemos a preferência! 🍔🍟");
            
            delete conversations[chatId];
          }
        }
      }
    } else if (aiMessage) {
      await sendWhatsAppMessage(chatId, aiMessage);
    }
  } catch (error) {
    console.error("Erro na OpenAI:", error);
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Servidor do Agente rodando na porta ${PORT}`);
});
