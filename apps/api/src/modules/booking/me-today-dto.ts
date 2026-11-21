import { ApiProperty } from '@nestjs/swagger';

class MeTodayCustomerDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) id!: string | null;
  @ApiProperty() name!: string;
}

class MeTodayAppointmentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty({ enum: ['confirmed', 'checked_in', 'in_progress', 'completed', 'no_show'] })
  status!: string;
  @ApiProperty({ type: 'integer' }) version!: number;
  @ApiProperty() serviceName!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) resourceId!: string | null;
  @ApiProperty({ type: String, nullable: true }) resourceName!: string | null;
  @ApiProperty({ type: MeTodayCustomerDto }) customer!: MeTodayCustomerDto;
  @ApiProperty({ type: String, nullable: true }) contactPhoneE164!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) performerAckAt!:
    string | null;
}

class MeTodayShiftDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'date' }) workDate!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
}

class MeTodayTimeOffDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty({ enum: ['approved', 'pending'] }) status!: 'approved' | 'pending';
}

export class MeTodayDto {
  @ApiProperty({ format: 'date' }) date!: string;
  @ApiProperty({ type: [MeTodayAppointmentDto] }) appointments!: MeTodayAppointmentDto[];
  @ApiProperty({ type: [MeTodayShiftDto] }) shifts!: MeTodayShiftDto[];
  @ApiProperty({ type: [MeTodayTimeOffDto] }) timeOff!: MeTodayTimeOffDto[];
  @ApiProperty({ type: String, enum: ['time_off', 'no_shift'], nullable: true })
  offToday!: 'time_off' | 'no_shift' | null;
}
