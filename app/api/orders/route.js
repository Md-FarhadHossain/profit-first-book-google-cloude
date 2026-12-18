import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { orders, partialOrders } from '@/lib/db/schema';
import { eq, or, and, not, inArray } from 'drizzle-orm';
import { sendConfirmationSMS } from '@/lib/smsProvider';
import { parseAddress } from '@/lib/addressParser';
import {
  BOOK_PRICE,
  DEFAULT_SHIPPING_METHOD_BN,
  POST_ID,
  POST_TYPE,
  PRODUCT_ID,
  calculateOrderPricing,
} from '@/lib/pricing';

export async function POST(request) {
  try {
    const data = await request.json();

    if (!data.name?.trim() || !data.number?.trim() || !data.address?.trim()) {
      return NextResponse.json(
        { success: false, message: "Name, phone number, and address are required." },
        { status: 400 }
      );
    }

    // ======== AUTHORITATIVE SERVER-SIDE PRICING ========
    const pricing = calculateOrderPricing({
      items: data.items,
      quantity: data.quantity,
    });
    const shippingLabel =
      typeof data.shipping === 'string' && data.shipping.trim()
        ? data.shipping.trim()
        : DEFAULT_SHIPPING_METHOD_BN;
    // ===================================================
    
    // ======== DUPLICATE ORDER PREVENTION ========
    if (data.number) {
      const existingActiveOrder = await db.select()
        .from(orders)
        .where(
          and(
            eq(orders.number, data.number),
            not(inArray(orders.status, ['Delivered', 'Cancelled', 'Returned', 'Abandoned', 'Fake']))
          )
        )
        .limit(1);

      if (existingActiveOrder.length > 0) {
        return NextResponse.json({ 
          success: false, 
          reason: "active_order_exists",
          message: "An active order already exists for this phone number." 
        }, { status: 409 });
      }
    }
    // ============================================

    const orderId = `ORD-${Math.floor(10000 + Math.random() * 90000)}`;
    
    // ======== AI GENDER DETECTION ========
    let predictedGender = 'unknown';
    if (data.name && process.env.GROQ_API_KEY) {
      try {
        const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: "openai/gpt-oss-120b",
            messages: [{
              role: "user",
              content: `What is the typical gender for the Bangladeshi name '${data.name}'? Reply with ONLY 'm' for male, 'f' for female, or 'unknown'. Do not include any other text.`
            }],
            temperature: 1,
            max_completion_tokens: 2048,
            top_p: 1,
            reasoning_effort: "medium"
          })
        });
        
        if (groqResponse.ok) {
          const groqData = await groqResponse.json();
          const reply = groqData.choices[0]?.message?.content?.trim().toLowerCase();
          if (reply === 'm' || reply === 'f') {
            predictedGender = reply;
          }
        } else {
          console.error("Groq API error response:", await groqResponse.text());
        }
      } catch (err) {
        console.error("Groq API fetch error:", err);
      }
    }
    // =====================================
    
    // ======== ADDRESS PARSING ========
    const parsedLocation = parseAddress(data.address);
    // =================================
    
    const inserted = await db.insert(orders).values({
      orderId,
      name: data.name.trim(),
      number: data.number.trim(),
      address: data.address.trim(),
      shipping: shippingLabel,
      shippingCost: pricing.shippingCost,
      totalValue: pricing.totalValue,
      status: data.status || "Processing",
      phoneCallStatus: data.phoneCallStatus || "Pending",
      items: pricing.items,
      currency: pricing.currency,
      postId: data.postId || String(POST_ID),
      postType: data.postType || POST_TYPE,
      clientInfo: data.clientInfo,
      marketing: data.marketing,
      gender: predictedGender,
      district: parsedLocation.district,
      thana: parsedLocation.thana,
      note: data.note || null,
      scheduledDate: data.scheduledDate || null
    }).returning({ id: orders.id, orderId: orders.orderId, gender: orders.gender });
    
    try {
      if (inserted[0]?.orderId) {
        await sendConfirmationSMS(data.number, data.name, inserted[0].orderId);
      }
    } catch (smsError) {
      console.error("SMS Failed:", smsError);
    }

    // Cleanup the abandoned cart (partial_orders) that directly links to this submission.
    // NOTE: Migration marking (isMigrated=true) is done ONLY from the abandoned orders panel
    // when explicitly converting an abandoned cart. On a normal order submission we simply
    // delete the partial order so it disappears from the abandoned list.
    try {
      const deviceId = data.deviceId || data.clientInfo?.deviceId;
      if (deviceId && data.number) {
        await db.delete(partialOrders).where(
          or(
            eq(partialOrders.deviceId, deviceId),
            eq(partialOrders.number, data.number)
          )
        );
      } else if (data.number) {
        await db.delete(partialOrders).where(eq(partialOrders.number, data.number));
      } else if (deviceId) {
        await db.delete(partialOrders).where(eq(partialOrders.deviceId, deviceId));
      }
    } catch (cleanupError) {
      console.error("Failed to cleanup partial order:", cleanupError);
    }
    // CAPI Recovery Event
    if (data.isRecoveredOrder && inserted[0]?.orderId) {
      try {
        const pixelId = process.env.NEXT_PUBLIC_FB_PIXEL_ID;
        const accessToken = process.env.FB_ACCESS_TOKEN;
        
        if (pixelId && accessToken) {
          const crypto = require('crypto');
          const hashFn = (val) => val ? crypto.createHash('sha256').update(val.trim().toLowerCase()).digest('hex') : undefined;

          // Normalize phone number to BD CAPI format: 88XXXXXXXXXX (13 digits)
          // Handles: 01XXXXXXXXX, 8801XXXXXXXXX, 880 01XXXXXXXXX, +8801XXXXXXXXX
          let phoneRaw = data.number?.replace(/[^0-9]/g, '') || '';
          if (phoneRaw.startsWith('880') && phoneRaw.length === 13) {
            // already correct: 8801XXXXXXXXX
          } else if (phoneRaw.startsWith('88') && phoneRaw.length === 13) {
            // already correct: 8801XXXXXXXXX (same thing, just startsWith check)
          } else if (phoneRaw.startsWith('01') && phoneRaw.length === 11) {
            phoneRaw = '88' + phoneRaw;  // 01XXXXXXXXX → 8801XXXXXXXXX
          } else if (phoneRaw.length === 10) {
            phoneRaw = '880' + phoneRaw; // edge case: 10-digit without leading 0
          }
          // else: leave as-is, let Facebook handle or reject
          
          let userFbp, userFbc, userIp, userAgent;
          
          if (data.clientInfo) {
              userIp = data.clientInfo.ip;
              userAgent = data.clientInfo.userAgent || data.userAgent;
              userFbp = data.clientInfo.fbp;
              userFbc = data.clientInfo.fbc;
          }

          const capiPayload = {
            data: [
              {
                event_name: 'Purchase',
                event_time: Math.floor(Date.now() / 1000),
                action_source: 'website',
                event_source_url: 'https://profit-first-book.com/',
                event_id: inserted[0].orderId,
                user_data: {
                  ph: hashFn(phoneRaw),
                  fn: data.name ? hashFn(data.name.split(' ')[0]) : undefined,
                  ge: (predictedGender === 'm' || predictedGender === 'f') ? hashFn(predictedGender) : undefined,
                  client_ip_address: userIp,
                  client_user_agent: userAgent,
                  fbp: userFbp,
                  fbc: userFbc,
                  st: parsedLocation.district ? hashFn(parsedLocation.district.toLowerCase()) : undefined,
                  ct: parsedLocation.thana ? hashFn(parsedLocation.thana.toLowerCase()) : undefined,
                  zp: parsedLocation.postal_code ? hashFn(parsedLocation.postal_code) : undefined,
                  country: hashFn('bd')
                },
                custom_data: {
                  currency: pricing.currency,
                  value: pricing.totalValue,
                  content_type: 'product',
                  contents: pricing.items.map(i => ({
                    id: i.postId || i.item_id || PRODUCT_ID,
                    quantity: i.quantity || 1,
                    item_price: BOOK_PRICE,
                  }))
                }
              }
            ]
          };

          const fbGraphUrl = `https://graph.facebook.com/v22.0/${pixelId}/events?access_token=${accessToken}`;

          console.log('[CAPI Recovery] Sending event for order:', inserted[0].orderId, {
            phone: phoneRaw ? phoneRaw.slice(0, 6) + '****' : 'MISSING',
            hasFbp: !!userFbp,
            hasFbc: !!userFbc,
            hasIp: !!userIp,
            hasUserAgent: !!userAgent,
          });
          
          const capiRes = await fetch(fbGraphUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(capiPayload),
          });
          const capiResBody = await capiRes.json();
          console.log('[CAPI Recovery] Facebook response:', JSON.stringify(capiResBody));
        }
      } catch (e) {
        console.error("Failed to send recovered CAPI event", e);
      }
    }
    
    return NextResponse.json({ 
      success: true, 
      orderId: inserted[0].orderId, 
      insertedId: inserted[0].id,
      gender: inserted[0].gender,
      district: parsedLocation.district,
      thana: parsedLocation.thana,
      zip: parsedLocation.postal_code,
      bookPrice: pricing.unitPrice,
      bookSubtotal: pricing.bookSubtotal,
      shippingCost: pricing.shippingCost,
      totalValue: pricing.totalValue,
      quantity: pricing.quantity
    });
  } catch (error) {
    console.error("Order Creation Error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function GET(request) {
  try {
    let allOrders = await db.select().from(orders);
    
    // Sort oldest to newest to compute order occurrence
    allOrders.sort((a, b) => new Date(a.date) - new Date(b.date));
    
    const phoneCounts = {};
    const orderOccurrences = {};

    allOrders.forEach(o => {
      let phone = o.number?.trim() || "N/A";
      if (phone !== "N/A") {
        // basic normalization: remove non-digits
        phone = phone.replace(/\D/g, '');
        if (phone.startsWith('880')) phone = phone.substring(2);
        
        phoneCounts[phone] = (phoneCounts[phone] || 0) + 1;
        orderOccurrences[o.id] = phoneCounts[phone];
      } else {
        orderOccurrences[o.id] = 1;
      }
    });

    // Reverse sort so newest first
    allOrders.sort((a, b) => new Date(b.date) - new Date(a.date));

    const mappedOrders = allOrders.map(o => ({
      id: o.id.toString(),
      orderId: o.orderId,
      customer: { name: o.name, phone: o.number },
      address: o.address,
      district: o.district || "",
      thana: o.thana || "",
      shippingMethod: o.shipping,
      shippingCost: o.shippingCost,
      totalValue: o.totalValue,
      items: o.items || [],
      ip: o.clientInfo?.ip || "",
      userAgent: o.clientInfo?.userAgent || "",
      deviceId: o.clientInfo?.deviceId || "",
      status: o.status,
      callStatus: o.phoneCallStatus || "Pending",
      smsStatus: o.smsStatus,
      note: o.note,
      gender: o.gender,
      trackingCode: o.trackingCode || null,
      consignmentId: o.consignmentId || null,
      courierStatus: o.courierStatus || "pending",
      date: (o.date && !o.date.includes('Z') && !o.date.includes('+')) ? o.date.replace(' ', 'T') + 'Z' : o.date,
      shippedAt: o.shippedAt || null,
      deliveredAt: o.deliveredAt || null,
      returnedAt: o.returnedAt || null,
      courierNote: o.courierNote || null,
      scheduledDate: o.scheduledDate || null,
      historicalOrderCount: orderOccurrences[o.id] || 1
    }));
    
    return NextResponse.json(mappedOrders);
  } catch (error) {
    console.error("Fetch Orders Error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
